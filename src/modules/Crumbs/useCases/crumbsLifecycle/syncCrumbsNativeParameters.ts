import { logger } from '#/infra/logger/appLogger';
import { trackStore, type TrackStoreState } from '#/modules/Arrangement/stores';

import { CRUMBS_PERSISTED_PARAM_IDS, type CrumbsPersistedParamId } from '../../models/CrumbsParameterMap';
import { setCrumbsParam } from '../../repositories/crumbsBridge/setCrumbsParam';
import { crumbsEngineAttachmentStore } from '../../stores/crumbsEngineAttachmentStore';
import { readCrumbsNativeLifecycle } from '../../stores/crumbsNativeLifecycleStore';
import { isCrumbsParamPreviewing, resolveCrumbsProjectParameters } from '../../stores/crumbsStore';

const CRUMBS_DEVICE_TYPE = 'builtin-crumbs';

type SyncedCrumbsParams = Partial<Record<CrumbsPersistedParamId, number>>;

type CrumbsParamSyncState = {
    syncedParams: Map<string, SyncedCrumbsParams>;
    inFlightParams: Map<string, SyncedCrumbsParams>;
    pendingParamSync: Set<string>;
    needsResyncOnAttach: Set<string>;
    resyncEpoch: Map<string, number>;
};

export type CrumbsParamSyncDeps = {
    isLive: (deviceId: string) => boolean;
    captureIsCurrent: (deviceId: string) => (() => boolean) | undefined;
    queue: (deviceId: string, work: () => Promise<void>) => void;
};

export type CrumbsParamSync = {
    push: (deviceId: string, isCurrent: () => boolean) => Promise<void>;
    syncIfChanged: (deviceId: string, parameterValues: Readonly<Record<string, unknown>> | undefined) => void;
    deleteDevice: (deviceId: string) => void;
    clear: () => void;
    subscribeAttachmentResync: () => () => void;
};

function readCrumbsDeviceParameterValues(
    state: TrackStoreState | null,
    deviceId: string
): Readonly<Record<string, unknown>> | undefined {
    for (const track of state?.tracks ?? []) {
        for (const device of track.devices) {
            if (device.type === CRUMBS_DEVICE_TYPE && device.id === deviceId) {
                return device.parameterValues;
            }
        }
    }
    return undefined;
}

function collectCrumbsParameterWrites(
    deviceId: string,
    resolved: Readonly<Record<CrumbsPersistedParamId, number>>,
    synced: SyncedCrumbsParams | undefined
): ReadonlyArray<readonly [CrumbsPersistedParamId, number]> {
    const writes: Array<readonly [CrumbsPersistedParamId, number]> = [];
    for (const paramId of CRUMBS_PERSISTED_PARAM_IDS) {
        if (isCrumbsParamPreviewing(deviceId, paramId)) {
            continue;
        }
        const value = resolved[paramId];
        if (synced !== undefined && synced[paramId] === value) {
            continue;
        }
        writes.push([paramId, value]);
    }
    return writes;
}

function hasUnsyncedCrumbsParameters(
    deviceId: string,
    parameterValues: Readonly<Record<string, unknown>> | undefined,
    synced: SyncedCrumbsParams | undefined,
    inFlight: SyncedCrumbsParams | undefined
): boolean {
    const effective: SyncedCrumbsParams | undefined = synced || inFlight ? { ...synced, ...inFlight } : undefined;
    if (effective === undefined) {
        return true;
    }
    const resolved = resolveCrumbsProjectParameters(parameterValues);
    return collectCrumbsParameterWrites(deviceId, resolved, effective).length > 0;
}

async function pushDeviceParameters(
    deviceId: string,
    state: CrumbsParamSyncState,
    isCurrent: () => boolean
): Promise<void> {
    if (!isCurrent()) {
        return;
    }

    const epoch = state.resyncEpoch.get(deviceId) ?? 0;
    const parameterValues = readCrumbsDeviceParameterValues(trackStore.value, deviceId);
    const resolved = resolveCrumbsProjectParameters(parameterValues);
    const previous = state.syncedParams.get(deviceId);
    const writes = collectCrumbsParameterWrites(deviceId, resolved, previous);
    if (writes.length === 0) {
        if (!previous) {
            state.syncedParams.set(deviceId, {});
        }
        return;
    }

    const inFlight: SyncedCrumbsParams = {};
    for (const [paramId, value] of writes) {
        inFlight[paramId] = value;
    }
    state.inFlightParams.set(deviceId, inFlight);

    try {
        const results = await Promise.allSettled(
            writes.map(([paramId, value]) => setCrumbsParam(deviceId, paramId, value))
        );
        if (!isCurrent() || (state.resyncEpoch.get(deviceId) ?? 0) !== epoch) {
            return;
        }

        const next: SyncedCrumbsParams = { ...state.syncedParams.get(deviceId) };
        for (const [index, [paramId, value]] of writes.entries()) {
            const result = results[index];
            if (result?.status === 'fulfilled') {
                next[paramId] = value;
                continue;
            }
            const reason: unknown = result?.status === 'rejected' ? result.reason : 'unknown error';
            logger.warn(`[Crumbs] could not set native parameter "${paramId}" for ${deviceId}: ${String(reason)}`);
        }

        state.syncedParams.set(deviceId, next);
    } finally {
        if (state.inFlightParams.get(deviceId) === inFlight) {
            state.inFlightParams.delete(deviceId);
        }
    }
}

export function createCrumbsParamSync(deps: CrumbsParamSyncDeps): CrumbsParamSync {
    const state: CrumbsParamSyncState = {
        syncedParams: new Map<string, SyncedCrumbsParams>(),
        inFlightParams: new Map<string, SyncedCrumbsParams>(),
        pendingParamSync: new Set<string>(),
        needsResyncOnAttach: new Set<string>(),
        resyncEpoch: new Map<string, number>(),
    };

    const push = (deviceId: string, isCurrent: () => boolean): Promise<void> =>
        pushDeviceParameters(deviceId, state, isCurrent);

    const queueParameterSync = (deviceId: string): void => {
        if (state.pendingParamSync.has(deviceId)) {
            return;
        }
        const isCurrent = deps.captureIsCurrent(deviceId);
        if (!isCurrent) {
            return;
        }
        state.pendingParamSync.add(deviceId);
        deps.queue(deviceId, async () => {
            if (!isCurrent()) {
                return;
            }
            state.pendingParamSync.delete(deviceId);
            if (readCrumbsNativeLifecycle(deviceId) !== 'bound') {
                return;
            }
            await push(deviceId, isCurrent);
        });
    };

    const syncIfChanged = (
        deviceId: string,
        parameterValues: Readonly<Record<string, unknown>> | undefined
    ): void => {
        if (
            hasUnsyncedCrumbsParameters(
                deviceId,
                parameterValues,
                state.syncedParams.get(deviceId),
                state.inFlightParams.get(deviceId)
            )
        ) {
            queueParameterSync(deviceId);
        }
    };

    const deleteDevice = (deviceId: string): void => {
        state.syncedParams.delete(deviceId);
        state.inFlightParams.delete(deviceId);
        state.pendingParamSync.delete(deviceId);
        state.needsResyncOnAttach.delete(deviceId);
        state.resyncEpoch.delete(deviceId);
    };

    const clear = (): void => {
        state.syncedParams.clear();
        state.inFlightParams.clear();
        state.pendingParamSync.clear();
        state.needsResyncOnAttach.clear();
        state.resyncEpoch.clear();
    };

    const subscribeAttachmentResync = (): (() => void) => {
        let previouslyAttached = new Set<string>(crumbsEngineAttachmentStore.value ?? []);
        return crumbsEngineAttachmentStore.subscribe((attachedIds) => {
            const currentAttached = attachedIds ?? new Set<string>();
            for (const deviceId of previouslyAttached) {
                if (!currentAttached.has(deviceId) && deps.isLive(deviceId)) {
                    state.resyncEpoch.set(deviceId, (state.resyncEpoch.get(deviceId) ?? 0) + 1);
                    state.syncedParams.delete(deviceId);
                    state.inFlightParams.delete(deviceId);
                    state.needsResyncOnAttach.add(deviceId);
                }
            }
            for (const deviceId of currentAttached) {
                if (!previouslyAttached.has(deviceId) && state.needsResyncOnAttach.has(deviceId)) {
                    state.needsResyncOnAttach.delete(deviceId);
                    if (deps.isLive(deviceId)) {
                        queueParameterSync(deviceId);
                    }
                }
            }
            previouslyAttached = new Set(currentAttached);
        });
    };

    return { push, syncIfChanged, deleteDevice, clear, subscribeAttachmentResync };
}
