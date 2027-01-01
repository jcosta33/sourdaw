/**
 * One native Crumbs instance per Crumbs device on the project, for as long as
 * the device is on it (#4204).
 *
 * The panel used to own that lifetime: it created the runtime on mount and
 * destroyed it on unmount. That made the sampler audible only while its window
 * was open — the mapper splices a Crumbs device onto its strip by the instance
 * the engine holds, so a closed panel left the device with no native body, and
 * the strip fell back to Web Audio mid-session. A device on a track is a device
 * that has to sound whether or not anyone is looking at it, so the project is
 * what the instance follows.
 *
 * Modelled on `syncKneadToEngine`: one subscription to `trackStore`, and the
 * whole of the device population re-read from it on every notification rather
 * than a list each mutation site is expected to maintain.
 *
 * ## The restore must not dirty the project
 *
 * A device coming back from a saved project carries its sample path in project
 * truth, and the native instance starts empty — so the appearance has to load
 * it back. What it must *not* do is write that load's result into
 * `crumbsStore`: `initCrumbsDeviceStatePersistence` commits a document chunk
 * whenever a device's `playbackKey` (mode, file path, sample id) changes, and
 * the id a fresh instance assigns is its own counter's, not the saved one. So
 * the restore reads `CrumbsLoadResult` for its decode warnings and writes
 * nothing: `load_sample` already selects the sample it just decoded inside the
 * instance after the lifecycle configures its playback mode. Every field the
 * panel displays was hydrated from the document by
 * `ensureCrumbsInstanceFromProject` a moment earlier.
 *
 * ## Serialised per device
 *
 * A create is a round trip, and a device can be removed — by an undo, by a
 * track delete — before it comes back. Unserialised, the removal's destroy
 * would reach the native side first and the create would leave an instance
 * behind for a device that no longer exists. Each device id therefore has its
 * own chain, and work queued for it runs in the order the project changed.
 */

import { logger } from '#/infra/logger/appLogger';
import { trackStore, type TrackStoreState } from '#/modules/Arrangement/stores';
import { subscribeToProjectStoreProjections, whenProjectLoadsSettled } from '#/modules/CrdtDocument/useCases';

import { createCrumbsInstance } from '../../repositories/crumbsBridge/createCrumbsInstance';
import { destroyCrumbsInstance } from '../../repositories/crumbsBridge/destroyCrumbsInstance';
import { isCrumbsNativeAvailable } from '../../repositories/crumbsBridge/isCrumbsNativeAvailable';
import { loadSample } from '../../repositories/crumbsBridge/loadSample';
import { setCrumbsMode } from '../../repositories/crumbsBridge/setCrumbsMode';
import {
    holdCrumbsInstanceAttachment,
    releaseCrumbsInstanceAttachment,
    markCrumbsInstanceAttached,
    markCrumbsInstanceDetached,
} from '../../stores/crumbsEngineAttachmentStore';
import {
    forgetCrumbsInstanceLifecycle,
    markCrumbsInstanceBound,
    markCrumbsInstanceCreating,
    markCrumbsInstanceFailed,
    markCrumbsInstanceRestoreFailed,
    readCrumbsNativeLifecycle,
} from '../../stores/crumbsNativeLifecycleStore';
import {
    cancelCrumbsProjectRetirementPending,
    markCrumbsProjectRetirementPending,
    releaseCrumbsProjectRetirementPending,
    subscribeCrumbsProjectRetirement,
} from '../../stores/crumbsProjectRetirement';
import { crumbsStore, removeInstance } from '../../stores/crumbsStore';
import { beginNativeOpening, finishNativeOpening } from '../../stores/nativeOpeningWitness';
import { ensurePadInstance, removePadInstance } from '../../stores/padStore';
import { ensureSliceInstance, removeSliceInstance } from '../../stores/sliceStore';
import { syncCrumbsRecordingState } from '../recording/syncCrumbsRecordingState';

import { ensureCrumbsInstanceFromProject } from './ensureCrumbsInstanceFromProject';
import {
    clearCrumbsParamSyncState,
    createCrumbsParamSyncState,
    deleteCrumbsParamSyncDevice,
    hasUnsyncedCrumbsParameters,
    pushCrumbsNativeParameters,
    queueCrumbsParameterSync,
    readCrumbsDevices,
    subscribeCrumbsAttachmentParamResync,
    type CrumbsParamSyncState,
    type SyncedCrumbsParams,
} from './syncCrumbsNativeParameters';

import type { CrumbsMode } from '../../models/CrumbsTypes';

/** The project's device type for the Crumbs sampler (`CrumbsDescriptor`). */
const CRUMBS_DEVICE_TYPE = 'builtin-crumbs';

/**
 * The refusal `create_crumbs` answers for an id it already holds. Not an error
 * for this sync: something else — the panel of an older session, a create this
 * chain already ran — bound the id, and the instance the device needs exists.
 */
function isDuplicateInstanceRefusal(error: unknown): boolean {
    return error instanceof Error && error.message.includes('already exists');
}

function crumbsDeviceIds(state: TrackStoreState | null): ReadonlySet<string> {
    return new Set(readCrumbsDevices(state).keys());
}

async function restoreInstanceSample(deviceId: string): Promise<void> {
    const filePath = crumbsStore.value?.[deviceId]?.activeSample?.filePath;
    if (!filePath) {
        return;
    }
    try {
        const restored = await loadSample(deviceId, filePath);
        if (restored.decodeWarningCount > 0) {
            logger.warn(
                `[Crumbs] restored "${filePath}" for ${deviceId} after skipping ` +
                    `${String(restored.decodeWarningCount)} corrupt audio packet(s):`,
                restored.decodeWarnings
            );
        }
    } catch (error) {
        // A missing asset does not make the correctly configured sampler unusable.
        logger.warn(`[Crumbs] could not restore "${filePath}" for ${deviceId}: ${String(error)}`);
    }
}

async function restoreInstancePlayback(
    deviceId: string,
    restoreSample: boolean,
    isCurrent: () => boolean,
    syncedParams: Map<string, SyncedCrumbsParams>
): Promise<void> {
    const modeWatch = watchPlaybackMode(deviceId);
    let appliedRevision = -1;
    let samplePending = restoreSample;
    try {
        // Mode changes can arrive during either native round trip, including
        // a change away from the original mode and back while decoding.
        while (isCurrent() && appliedRevision !== modeWatch.read().revision) {
            const attempt = await attemptPlaybackMode(deviceId, modeWatch, isCurrent);
            if (attempt.status === 'superseded') {
                continue;
            }
            if (attempt.status === 'aborted') {
                return;
            }
            appliedRevision = attempt.appliedRevision;
            if (appliedRevision === modeWatch.read().revision && samplePending) {
                samplePending = false;
                await restoreInstanceSample(deviceId);
            }
        }
        if (isCurrent()) {
            await pushCrumbsNativeParameters(deviceId, syncedParams, isCurrent);
        }
        if (isCurrent()) {
            markCrumbsInstanceBound(deviceId);
        }
    } catch (error) {
        if (!isCurrent()) {
            return;
        }
        logger.warn(`[Crumbs] could not restore playback for ${deviceId}: ${String(error)}`);
        markCrumbsInstanceRestoreFailed(deviceId);
    } finally {
        modeWatch.stop();
    }
}

type PlaybackModeWatch = {
    read: () => { mode: CrumbsMode | undefined; revision: number };
    stop: () => void;
};

type PlaybackModeAttempt =
    { status: 'applied'; appliedRevision: number } | { status: 'superseded' } | { status: 'aborted' };

function watchPlaybackMode(deviceId: string): PlaybackModeWatch {
    let mode = crumbsStore.value?.[deviceId]?.mode;
    let revision = 0;
    const stop = crumbsStore.subscribe((instances) => {
        const currentMode = instances?.[deviceId]?.mode;
        if (currentMode !== mode) {
            mode = currentMode;
            revision += 1;
        }
    });
    return {
        read: () => ({ mode, revision }),
        stop,
    };
}

async function attemptPlaybackMode(
    deviceId: string,
    modeWatch: PlaybackModeWatch,
    isCurrent: () => boolean
): Promise<PlaybackModeAttempt> {
    const { mode, revision } = modeWatch.read();
    if (mode === undefined) {
        throw new Error('Sampler state disappeared during restore');
    }
    try {
        await setCrumbsMode(deviceId, mode);
    } catch (error) {
        if (revision !== modeWatch.read().revision) {
            return { status: 'superseded' };
        }
        throw error;
    }
    if (!isCurrent()) {
        return { status: 'aborted' };
    }
    return { status: 'applied', appliedRevision: revision };
}

function observeNativeDefault(deviceId: string) {
    const initialState = crumbsStore.value?.[deviceId];
    let untouchedQuick = initialState?.mode === 'quick' && !initialState.activeSample;
    // The native engine starts in Quick. A switch away and back still needs a write.
    const stop = crumbsStore.subscribe((instances) => {
        if (instances?.[deviceId]?.mode !== 'quick') {
            untouchedQuick = false;
        }
    });
    return {
        isUntouched: () => untouchedQuick && !crumbsStore.value?.[deviceId]?.activeSample,
        stop,
    };
}

type CrumbsInstanceOpening = {
    isCurrent: () => boolean;
    mayAdoptDuplicate: () => boolean;
    onCreated: () => void;
    onDispatch: () => void;
    syncedParams: Map<string, SyncedCrumbsParams>;
};

async function openInstance(deviceId: string, opening: CrumbsInstanceOpening): Promise<void> {
    const { isCurrent, mayAdoptDuplicate, onCreated, onDispatch, syncedParams } = opening;
    if (!isCurrent()) {
        return;
    }
    // Recorded before the round trip so a panel opening while it is in flight
    // reads an undecided device rather than a failed one.
    markCrumbsInstanceCreating(deviceId);
    // Seeded from project truth before the round trip, so the sample path the
    // restore below reads is the document's and not a module default.
    ensureCrumbsInstanceFromProject(deviceId);
    ensurePadInstance(deviceId);
    ensureSliceInstance(deviceId);

    const nativeDefault = observeNativeDefault(deviceId);

    try {
        onDispatch();
        const { attached } = await createCrumbsInstance(deviceId);
        if (!isCurrent()) {
            nativeDefault.stop();
            return;
        }
        onCreated();
        if (attached) {
            markCrumbsInstanceAttached(deviceId);
        }
    } catch (error) {
        nativeDefault.stop();
        if (!isCurrent()) {
            return;
        }
        if (isDuplicateInstanceRefusal(error) && mayAdoptDuplicate()) {
            // The id is bound, so the device has a sampler; which creator made
            // it does not change what a write reaches.
            logger.debug(`[Crumbs] instance ${deviceId} is already bound to the engine`);
            // A surviving instance already owns its sample pool.
            await restoreInstancePlayback(deviceId, false, isCurrent, syncedParams);
            if (!isCurrent()) {
                return;
            }
            await syncCrumbsRecordingState(deviceId, 'attach');
            return;
        }
        // Rolled back for the same reason the panel's own init used to roll it
        // back: a populated entry with no instance behind it is a device whose
        // every parameter write silently no-ops. The panel cannot read that
        // from the absence of the entry — its own mount seeds one straight back
        // through `ensureCrumbsInstanceFromProject` — so the failure is
        // recorded here instead.
        logger.warn(`[Crumbs] could not create the native instance for ${deviceId}: ${String(error)}`);
        markCrumbsInstanceFailed(deviceId);
        removeInstance(deviceId);
        removePadInstance(deviceId);
        removeSliceInstance(deviceId);
        return;
    }

    try {
        await syncCrumbsRecordingState(deviceId, 'attach');
    } finally {
        nativeDefault.stop();
    }
    if (!isCurrent()) {
        return;
    }
    if (nativeDefault.isUntouched()) {
        await pushCrumbsNativeParameters(deviceId, syncedParams, isCurrent);
        if (isCurrent()) {
            markCrumbsInstanceBound(deviceId);
        }
        return;
    }
    await restoreInstancePlayback(deviceId, true, isCurrent, syncedParams);
}

async function closeInstance(
    deviceId: string,
    closing: ClosingCrumbsCarrier,
    sync: NativeCrumbsSyncState
): Promise<void> {
    await syncCrumbsRecordingState(deviceId, 'detach');
    // The retraction leads the destroy, for the reason PluginHost states for a
    // hosted unload: between the native side dropping the instance and this
    // process hearing about it, a play that still read the mirror would build a
    // strip naming an instance the engine no longer holds, and the mapper
    // refuses that batch whole.
    markCrumbsInstanceDetached(deviceId);
    forgetCrumbsInstanceLifecycle(deviceId);
    try {
        await destroyCrumbsInstance(deviceId);
        const hold = closing.hold;
        if (hold) {
            hold.destroyed = true;
            releaseDestroyedCrumbsAttachment(sync.live, sync.heldIds, deviceId, hold);
        }
    } catch (error) {
        logger.warn(`[Crumbs] could not destroy the native instance for ${deviceId}: ${String(error)}`);
        holdFailedCloseCrumbsCarrier(sync, deviceId, closing);
    }
}

async function resyncCrumbsWhenLoadsSettled(isActive: () => boolean, hydrate: () => void): Promise<void> {
    await whenProjectLoadsSettled();
    if (isActive()) {
        hydrate();
    }
}

type CrumbsRetirementGateInput = {
    isActive: () => boolean;
    retire?: () => void;
    hydrate: () => void;
};

type CrumbsRetirementGate = {
    blocksHydration: () => boolean;
    dispose: () => void;
};

/**
 * Keep retirement from rebuilding a Crumbs session out of the outgoing stores.
 * A branch switch installs its incoming root before the branch write commits and
 * projects it, so only the projection after this retirement may reseed a
 * session. The shared pending state also fences panel-driven seeding while the
 * incoming root has not projected.
 */
function createCrumbsRetirementGate({ isActive, retire, hydrate }: CrumbsRetirementGateInput): CrumbsRetirementGate {
    let blocked = false;
    let generation = 0;
    let awaitingProjection = false;
    const pendingOwner = Symbol('Crumbs project retirement gate');

    const unsubscribeRetirement = subscribeCrumbsProjectRetirement(() => {
        blocked = true;
        markCrumbsProjectRetirementPending(pendingOwner);
        generation += 1;
        awaitingProjection = false;
        retire?.();
    });
    const unsubscribeProjection = subscribeToProjectStoreProjections(() => {
        if (!blocked || awaitingProjection) {
            return;
        }
        const current = generation;
        awaitingProjection = true;
        void resyncCrumbsWhenLoadsSettled(
            () => isActive() && generation === current,
            () => {
                if (!isActive() || generation !== current) {
                    return;
                }
                blocked = false;
                awaitingProjection = false;
                releaseCrumbsProjectRetirementPending(pendingOwner);
                hydrate();
            }
        );
    });

    return {
        blocksHydration: () => blocked,
        dispose: () => {
            if (blocked) {
                cancelCrumbsProjectRetirementPending(pendingOwner);
            }
            unsubscribeRetirement();
            unsubscribeProjection();
        },
    };
}

function syncBrowserCrumbsInstances(): () => void {
    let active = true;
    let previous = new Set<string>();
    const hydrate = (state: TrackStoreState | null): void => {
        const present = crumbsDeviceIds(state);
        for (const deviceId of previous) {
            if (!present.has(deviceId)) {
                removeInstance(deviceId);
                removePadInstance(deviceId);
                removeSliceInstance(deviceId);
            }
        }
        for (const deviceId of present) {
            if (!previous.has(deviceId) || !crumbsStore.value?.[deviceId]) {
                ensureCrumbsInstanceFromProject(deviceId);
                ensurePadInstance(deviceId);
                ensureSliceInstance(deviceId);
            }
        }
        previous = new Set(present);
    };
    const gate = createCrumbsRetirementGate({
        isActive: () => active,
        hydrate: () => hydrate(trackStore.value),
    });
    const unsubscribe = trackStore.subscribe((state) => {
        if (!gate.blocksHydration()) {
            hydrate(state);
        }
    });
    hydrate(trackStore.value);
    return () => {
        active = false;
        unsubscribe();
        gate.dispose();
    };
}

type NativeOpeningToken = { dispatched: boolean; opening: ReturnType<typeof beginNativeOpening> };
type AttachmentHold = { destroyed: boolean };
type ClosingCrumbsCarrier = { hold?: AttachmentHold };
type NativeCrumbsSyncState = {
    isActive: () => boolean;
    live: Map<string, NativeOpeningToken>;
    heldIds: Map<string, AttachmentHold>;
    closing: Map<string, ClosingCrumbsCarrier>;
    paramSync: CrumbsParamSyncState;
    queue: (deviceId: string, work: () => Promise<void>) => void;
};

function releaseDestroyedCrumbsAttachment(
    live: Map<string, NativeOpeningToken>,
    heldIds: Map<string, AttachmentHold>,
    deviceId: string,
    hold: AttachmentHold
): void {
    if (heldIds.get(deviceId) === hold && hold.destroyed && !live.has(deviceId)) {
        heldIds.delete(deviceId);
        releaseCrumbsInstanceAttachment(deviceId);
    }
}

function releaseRetiredCrumbsAttachment(heldIds: Map<string, AttachmentHold>, deviceId: string): void {
    heldIds.delete(deviceId);
    releaseCrumbsInstanceAttachment(deviceId);
}

function holdRetiredCrumbsCarrier(heldIds: Map<string, AttachmentHold>, deviceId: string): AttachmentHold {
    holdCrumbsInstanceAttachment(deviceId);
    const hold = { destroyed: false };
    heldIds.set(deviceId, hold);
    forgetCrumbsInstanceLifecycle(deviceId);
    void syncCrumbsRecordingState(deviceId, 'detach');
    return hold;
}

function holdFailedCloseCrumbsCarrier(
    sync: NativeCrumbsSyncState,
    deviceId: string,
    closing: ClosingCrumbsCarrier
): void {
    if (closing.hold) {
        return;
    }
    holdCrumbsInstanceAttachment(deviceId);
    const hold = { destroyed: false };
    sync.heldIds.set(deviceId, hold);
    closing.hold = hold;
}

function retireNativeCrumbsInstances(sync: NativeCrumbsSyncState): void {
    const { live, heldIds, closing, queue } = sync;
    for (const [deviceId, token] of live) {
        finishNativeOpening(deviceId, token.opening, false);
        // An undispatched successor owns no native instance to retire; keep its predecessor's hold.
        if (!token.dispatched) {
            continue;
        }
        const hold = holdRetiredCrumbsCarrier(heldIds, deviceId);
        queue(deviceId, async () => {
            try {
                await destroyCrumbsInstance(deviceId);
                hold.destroyed = true;
                releaseDestroyedCrumbsAttachment(live, heldIds, deviceId, hold);
            } catch (error) {
                logger.warn(`[Crumbs] could not destroy the retired instance for ${deviceId}: ${String(error)}`);
            }
        });
    }
    live.clear();
    clearCrumbsParamSyncState(sync.paramSync);
    for (const [deviceId, carrier] of closing) {
        if (carrier.hold) {
            continue;
        }
        carrier.hold = holdRetiredCrumbsCarrier(heldIds, deviceId);
    }
    for (const [deviceId, hold] of heldIds) {
        releaseDestroyedCrumbsAttachment(live, heldIds, deviceId, hold);
    }
}

function queueClosingCrumbsInstance(sync: NativeCrumbsSyncState, deviceId: string): void {
    removeInstance(deviceId);
    removePadInstance(deviceId);
    removeSliceInstance(deviceId);
    const closing: ClosingCrumbsCarrier = {};
    sync.closing.set(deviceId, closing);
    sync.queue(deviceId, async () => {
        try {
            await closeInstance(deviceId, closing, sync);
        } finally {
            if (sync.closing.get(deviceId) === closing) {
                sync.closing.delete(deviceId);
            }
        }
    });
}

function captureIsCurrentToken(sync: NativeCrumbsSyncState, deviceId: string): (() => boolean) | undefined {
    const token = sync.live.get(deviceId);
    if (!token) {
        return undefined;
    }
    return () => sync.isActive() && sync.live.get(deviceId) === token;
}

function hydrateNativeCrumbs(sync: NativeCrumbsSyncState, state: TrackStoreState | null): void {
    const present = readCrumbsDevices(state);

    for (const [deviceId, parameterValues] of present) {
        if (sync.live.has(deviceId)) {
            const lifecycle = readCrumbsNativeLifecycle(deviceId);
            if (lifecycle === 'failed' || lifecycle === 'restore-failed') {
                continue;
            }
            if (hasUnsyncedCrumbsParameters(deviceId, parameterValues, sync.paramSync.syncedParams.get(deviceId))) {
                queueCrumbsParameterSync(
                    sync.paramSync,
                    deviceId,
                    (id) => captureIsCurrentToken(sync, id),
                    sync.queue
                );
            }
            continue;
        }
        const token = { dispatched: false, opening: beginNativeOpening(deviceId) };
        sync.live.set(deviceId, token);
        sync.queue(deviceId, async () => {
            try {
                await openInstance(deviceId, {
                    isCurrent: () => sync.isActive() && sync.live.get(deviceId) === token,
                    mayAdoptDuplicate: () => !sync.heldIds.has(deviceId),
                    // Only this current opening may release the retired carrier's hold.
                    onCreated: () => releaseRetiredCrumbsAttachment(sync.heldIds, deviceId),
                    onDispatch: () => {
                        token.dispatched = true;
                    },
                    syncedParams: sync.paramSync.syncedParams,
                });
            } finally {
                finishNativeOpening(
                    deviceId,
                    token.opening,
                    sync.isActive() &&
                        sync.live.get(deviceId) === token &&
                        readCrumbsNativeLifecycle(deviceId) === 'bound'
                );
            }
        });
    }

    for (const deviceId of [...sync.live.keys()]) {
        if (present.has(deviceId)) {
            continue;
        }
        const token = sync.live.get(deviceId);
        sync.live.delete(deviceId);
        deleteCrumbsParamSyncDevice(sync.paramSync, deviceId);
        if (token) {
            finishNativeOpening(deviceId, token.opening, false);
            if (token.dispatched) {
                queueClosingCrumbsInstance(sync, deviceId);
            } else {
                removeInstance(deviceId);
                removePadInstance(deviceId);
                removeSliceInstance(deviceId);
            }
            const hold = sync.heldIds.get(deviceId);
            if (hold) {
                releaseDestroyedCrumbsAttachment(sync.live, sync.heldIds, deviceId, hold);
            }
        }
    }
}

function createNativeQueue(isActive: () => boolean): (deviceId: string, work: () => Promise<void>) => void {
    const chains = new Map<string, Promise<void>>();

    return (deviceId: string, work: () => Promise<void>): void => {
        const run = async (): Promise<void> => {
            await work();
            if (!isActive()) {
                await syncCrumbsRecordingState(deviceId, 'detach');
            }
        };
        const chain = (chains.get(deviceId) ?? Promise.resolve()).then(run, run);
        chains.set(deviceId, chain);
        void chain.then(() => {
            if (chains.get(deviceId) === chain) {
                chains.delete(deviceId);
            }
        });
    };
}

function disposeNativeCrumbsSync(sync: NativeCrumbsSyncState): void {
    for (const deviceId of sync.heldIds.keys()) {
        releaseCrumbsInstanceAttachment(deviceId);
    }
    for (const [deviceId, token] of sync.live) {
        finishNativeOpening(deviceId, token.opening, false);
        void syncCrumbsRecordingState(deviceId, 'detach');
    }
}

export function syncCrumbsNativeInstances(): () => void {
    if (!isCrumbsNativeAvailable()) {
        return syncBrowserCrumbsInstances();
    }

    let active = true;
    const live = new Map<string, NativeOpeningToken>();
    const heldIds = new Map<string, AttachmentHold>();
    const closing = new Map<string, ClosingCrumbsCarrier>();
    const queue = createNativeQueue(() => active);
    const sync: NativeCrumbsSyncState = {
        isActive: () => active,
        live,
        heldIds,
        closing,
        paramSync: createCrumbsParamSyncState(),
        queue,
    };

    const gate = createCrumbsRetirementGate({
        isActive: () => active,
        retire: () => retireNativeCrumbsInstances(sync),
        hydrate: () => hydrateNativeCrumbs(sync, trackStore.value),
    });
    const unsubscribe = trackStore.subscribe((state) => {
        if (!gate.blocksHydration()) {
            hydrateNativeCrumbs(sync, state);
        }
    });
    const unsubscribeAttachment = subscribeCrumbsAttachmentParamResync(
        sync.paramSync,
        (deviceId) => sync.live.has(deviceId),
        (deviceId) => captureIsCurrentToken(sync, deviceId),
        queue
    );

    return () => {
        active = false;
        unsubscribe();
        unsubscribeAttachment();
        gate.dispose();
        disposeNativeCrumbsSync(sync);
    };
}
