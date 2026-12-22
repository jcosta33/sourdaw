import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { parsePortablePluginId } from '#/utils/parsePortablePluginId';

import { type PluginInstance } from '../../repositories/pluginBridge/types';
import {
    defaultExternalPluginActivationState,
    externalPluginActivationStore,
    type ExternalPluginActivationStatus,
} from '../../stores/externalPluginActivationStore';
import {
    externalPluginParameterStore,
    writeExternalPluginParameterSnapshot,
} from '../../stores/externalPluginParameterStore';
import { reviseExternalPluginTail, writeExternalPluginTail } from '../../stores/externalPluginTailStore';

import { activationFailureMessage } from './activationFailureMessage';
import {
    carriedExternalPluginStateFence,
    carriedExternalPluginStates,
    type CarriedExternalPluginState,
} from './carriedExternalPluginStates';
import { clearExternalPluginRestoreFailure } from './clearExternalPluginRestoreFailure';
import { dropUnpublishedLoad } from './dropUnpublishedLoad';
import { externalLatencyReporters } from './externalLatencyReporters';
import {
    externalPluginActivationEpoch,
    externalPluginActivationOutcomes,
    externalPluginActivationTasks,
    type ExternalPluginActivationResult,
    type HeldPluginLoad,
    type HostedAdoptionWitness,
    type OvertakenExternalPluginActivation,
} from './externalPluginActivationTasks';
import { externalPluginRestoreFailures } from './externalPluginRestoreFailures';
import { externalPluginServiceMessages } from './externalPluginServiceMessages';
import {
    loadedExternalInstancePluginIds,
    loadedExternalInstancePortableIds,
    loadedExternalInstances,
} from './loadedExternalInstances';
import { loadPlugin, SUPERSEDED_HOSTED_ACTIVATION } from './loadPlugin';
import { markExternalPluginRestoreFailure } from './markExternalPluginRestoreFailure';
import { pendingKeyedUnloadGenerations, pendingKeyedUnloads } from './pendingKeyedUnloads';
import { PENDING_UNLOAD_WAIT_TIMEOUT_MS } from './pendingUnloadWaitTimeout';
import { pluginNotScannedMessage } from './pluginNotScannedMessage';
import { releaseConsumedCarry } from './releaseConsumedCarry';
import { rememberOvertakenTask } from './rememberOvertakenTask';
import { requireMatchingHeldAdoption } from './requireMatchingHeldAdoption';
import { resolveDevicePluginLoad, type DevicePluginLoad } from './resolveDevicePluginLoad';
import { restorePluginState } from './restorePluginState';
import { pluginLifecycleScheduler } from './serializePluginLifecycle';
import { settleActivationTask } from './settleActivationTask';
import { settleOvertakenActivation } from './settleOvertakenActivation';
import { SUPERSEDED_LOAD, SUPERSEDED_RESTORE } from './supersededActivationOutcomes';
import { tailRevisionsDuringLoad } from './tailRevisionsDuringLoad';
import { toExternalPluginParameters } from './toExternalPluginParameters';
import { watchExternalPluginLatency } from './watchExternalPluginLatency';
import { watchExternalPluginParameterEvents } from './watchExternalPluginParameterEvents';
import { watchExternalPluginParameterRescan } from './watchExternalPluginParameterRescan';
import { watchExternalPluginService } from './watchExternalPluginService';
import { watchExternalPluginTail } from './watchExternalPluginTail';

type ActivateExternalPluginInput = {
    /** The project's id for the plugin. The load may ask for another one. */
    pluginId: string;
    portableId?: string;
    /** Names the plugin to the musician when it is not among the scanned ones. */
    pluginName?: string;
    instanceId: string;
    stateChunk?: string;
    reloadIdentity?: { projectId: string; deviceId: string; isCurrent: () => boolean };
    /**
     * Sink for this instance's latency in MILLISECONDS (PH-4): the value read at
     * activation, and every runtime change the native host pushes afterwards.
     * Callers wire it to their latency registry keyed by engine device id;
     * injected rather than imported so this module keeps no AudioEngine edge.
     *
     * Milliseconds, not samples: the host converts at the rate the plugin was
     * activated with, and reports the same figure again over the runtime
     * latency-change event, which carries no rate for a caller to divide by.
     */
    onLatencyMs?: (latencyMs: number) => void;
};

const NO_ENGINE_MESSAGE = 'Loaded without a running native engine — this plugin processes no audio yet.';

function isRestoreFailure(outcome: ExternalPluginActivationResult | undefined): boolean {
    return outcome?.status === 'failed' && outcome.stage === 'restore';
}

/** The instance an overtaken load left, else a fresh load. */
async function loadOrTakeHeldInstance(
    pluginId: string,
    instanceId: string,
    heldInstance: PluginInstance | null,
    identity: ActivationLoadIdentity,
    readRetryId: (error: unknown) => string | undefined
): Promise<PluginInstance> {
    if (heldInstance !== null) {
        return heldInstance;
    }
    return loadPlugin(pluginId, instanceId, identity, readRetryId);
}

/**
 * With no scanned row, the saved id is a path hash that stops resolving when the
 * plugin moves, so a refused load is asked for once more by descriptor id. A
 * removal or rebuild admitted meanwhile owns the instance, and a second load
 * would queue behind it and leave a plugin nothing holds.
 */
function readSecondLoadId(
    { pluginId, instanceId, portableId }: ActivateExternalPluginInput,
    load: DevicePluginLoad,
    attempt: ActivationAttempt
): string | undefined {
    const descriptorId = parsePortablePluginId(portableId)?.descriptorId;
    if (load.isScanned || descriptorId === pluginId) {
        return undefined;
    }
    if (pendingKeyedUnloads.has(instanceId) || !attempt.isCurrentActivation()) {
        return undefined;
    }
    return descriptorId;
}

/** Publish what a loaded instance reports about itself; answers the pending attachment when no engine took it. */
function publishLoadedInstance(
    pluginId: string,
    instanceId: string,
    instance: PluginInstance,
    onLatencyMs: ((latencyMs: number) => void) | undefined
): ExternalPluginActivationResult {
    // Before anything else reads it. The metadata is in hand here, so the automation menu is populated
    // without a second round trip; a plugin that re-declares its parameters later is picked up by
    // `refreshExternalPluginParameters`.
    writeExternalPluginParameterSnapshot(instanceId, {
        engineAttached: instance.engine_plugin_id !== null,
        parameters: toExternalPluginParameters(instance.parameters),
    });
    // What an export reserves after the last note for this instance's decay; later revisions arrive over
    // `plugin-tail-changed`. A figure held during the load applies only if its native sequence outranks
    // this answer's.
    writeExternalPluginTail(instanceId, {
        tailSamples: instance.tail_samples,
        sequence: instance.tail_sequence,
    });
    const heldTail = tailRevisionsDuringLoad.get(instanceId);
    if (heldTail !== undefined) {
        reviseExternalPluginTail(instanceId, heldTail);
    }
    tailRevisionsDuringLoad.delete(instanceId);
    if (instance.engine_plugin_id === null) {
        // Loaded, but no native engine was running to attach it to, so it renders nothing yet. The first
        // graph batch starts one and takes this instance over, and `markExternalPluginEngineAttached`
        // clears the note below when it does — a pending attachment, not a failed one. Reporting it as
        // failed made every plugin loaded before the first play raise out of the committed action that
        // loaded it.
        setActivationStatus(instanceId, 'active', NO_ENGINE_MESSAGE);
        logger.warn(`External plugin ${pluginId} instance ${instanceId}: ${NO_ENGINE_MESSAGE}`);
        onLatencyMs?.(instance.latency_ms);
        return { status: 'active', attachment: 'pending' };
    }
    setActivationStatus(instanceId, 'active');
    // Report the latency read at activation (PH-4). loadPlugin always resolves a PluginInstance with a
    // numeric latency_ms (0 in the browser stub), so no runtime guard is needed. Later changes arrive
    // through the plugin-latency-changed subscription instead.
    onLatencyMs?.(instance.latency_ms);
    return { status: 'active' };
}

function activationSlot(instanceId: string): ExternalPluginActivationStatus | undefined {
    return externalPluginActivationStore.value?.byInstanceId[instanceId];
}

function writeActivationSlot(instanceId: string, slot: ExternalPluginActivationStatus): void {
    externalPluginActivationStore.update((state) => {
        const current = state ?? defaultExternalPluginActivationState;
        return { ...current, byInstanceId: { ...current.byInstanceId, [instanceId]: slot } };
    });
}

function setActivationStatus(instanceId: string, status: 'loading' | 'active' | 'error', message?: string): void {
    // A plain 'active' must not erase the out-of-service message the host raised
    // while this load was in flight: each change is published once.
    const shown = message ?? (status === 'active' ? externalPluginServiceMessages.get(instanceId) : undefined);
    writeActivationSlot(instanceId, shown ? { status, message: shown } : { status });
}

/**
 * The live state a teardown carried for this instance, when it came from the
 * same plugin: the same project id, and no other portable id where both the
 * producer's and the loaded row's are known. Every activation advances the slot here, carry or not, so a
 * teardown read from before this activation cannot plant a carry on the
 * instance it brings back.
 */
function takeCarriedState(instanceId: string, pluginId: string): CarriedExternalPluginState | undefined {
    carriedExternalPluginStateFence.advanceSlot(instanceId);
    const carried = carriedExternalPluginStates.get(instanceId);
    if (carried === undefined) {
        return undefined;
    }
    const loadedPortableId = loadedExternalInstancePortableIds.get(instanceId);
    const isAnotherPlugin =
        carried.portableId !== undefined && loadedPortableId !== undefined && carried.portableId !== loadedPortableId;
    if (carried.pluginId !== pluginId || isAnotherPlugin) {
        carriedExternalPluginStates.delete(instanceId);
        return undefined;
    }
    return carried;
}

/**
 * Restore carried live state into a fresh instance. A rejected carry is
 * dropped here; a restored one stays until the activation task settles (see
 * `releaseConsumedCarry`); one a later teardown overtook keeps it for the next
 * activation, which consumes it if the plugin accepted it (`overtaken`).
 */
async function restoreCarriedState(
    instanceId: string,
    pluginId: string,
    carried: CarriedExternalPluginState,
    { isCurrentActivation, holdsInstance }: { isCurrentActivation: () => boolean; holdsInstance: () => boolean }
): Promise<'restored' | 'overtaken' | 'rejected' | 'superseded'> {
    let rejection: string | null = null;
    try {
        await restorePluginState(instanceId, carried.stateChunk);
    } catch (error) {
        rejection = String(error);
    }
    if (rejection === null) {
        if (!isCurrentActivation()) {
            return 'overtaken';
        }
        clearExternalPluginRestoreFailure(instanceId);
        return 'restored';
    }
    // A task another activation replaced or a teardown forgot was refused by an instance that is gone,
    // not by these bytes, so the carry stays for the activation that holds the id now.
    if (!holdsInstance()) {
        return 'superseded';
    }
    // The plugin rejected these bytes even when a rebuild overtook the restore, so they are dropped and
    // reported here, once.
    carriedExternalPluginStates.delete(instanceId);
    carriedExternalPluginStateFence.advanceSlot(instanceId);
    logger.warn(`External plugin ${pluginId} instance ${instanceId} rejected its carried live state: ${rejection}`);
    notifyUser(`Unsaved edits in ${pluginId} could not be restored after the plugin was reloaded.`, 'warning');
    return 'rejected';
}

type PendingUnloadWait = 'settled' | 'timed-out';

/**
 * Ordering only: the unload's own outcome stays its caller's, so a rejection
 * counts as settled here. Bounded, because the native unload is not.
 */
function waitForPendingUnload(pendingUnload: Promise<void>): Promise<PendingUnloadWait> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = pendingUnload.then(
        (): PendingUnloadWait => 'settled',
        (): PendingUnloadWait => 'settled'
    );
    const deadline = new Promise<PendingUnloadWait>((resolve) => {
        timer = setTimeout(() => resolve('timed-out'), PENDING_UNLOAD_WAIT_TIMEOUT_MS);
    });
    return Promise.race([settled, deadline]).finally(() => clearTimeout(timer));
}

/** What the slot of a loaded instance shows, from its restore outcome and its engine attachment now. */
function loadedInstanceSlot(instanceId: string, pluginId: string): ExternalPluginActivationStatus {
    const outcome = externalPluginActivationOutcomes.get(instanceId);
    if (outcome?.status === 'failed' && outcome.stage === 'restore' && externalPluginRestoreFailures.has(instanceId)) {
        return { status: 'error', message: activationFailureMessage(pluginId, outcome.reason) };
    }
    if (externalPluginParameterStore.value?.byInstanceId[instanceId]?.engineAttached === false) {
        return { status: 'active', message: NO_ENGINE_MESSAGE };
    }
    const serviceMessage = externalPluginServiceMessages.get(instanceId);
    return serviceMessage ? { status: 'active', message: serviceMessage } : { status: 'active' };
}

/**
 * The timeout error describes an unload still pending. One that then rejects leaves the instance
 * loaded and live, and a later activation of a loaded instance answers without writing its slot,
 * so the slot shows the instance as it now stands, unless another writer replaced the error since.
 */
function reviveSlotAfterRejectedUnload(instanceId: string, pluginId: string, timeoutReason: string): void {
    if (activationSlot(instanceId)?.message !== timeoutReason || !loadedExternalInstances.has(instanceId)) {
        return;
    }
    writeActivationSlot(instanceId, loadedInstanceSlot(instanceId, pluginId));
}

/**
 * Activate once the queued unload of the same instance settles, so the
 * activation reflects the instance the unload leaves. An unload still pending
 * at the deadline keeps the instance and its pending entry; a later activation
 * waits again. A later unload of the instance or a runtime rebuild admitted
 * during the wait decided the instance's fate instead, so the waiter does not
 * reload: reloading would leave a plugin loaded that nothing in the project
 * holds (Remove, Undo, Redo).
 */
async function activateAfterPendingUnload(
    input: ActivateExternalPluginInput,
    pendingUnload: Promise<void>
): Promise<ExternalPluginActivationResult> {
    const unloadGeneration = pendingKeyedUnloadGenerations.get(input.instanceId);
    const activationEpoch = externalPluginActivationEpoch.current;
    if ((await waitForPendingUnload(pendingUnload)) === 'settled') {
        if (
            pendingKeyedUnloadGenerations.get(input.instanceId) !== unloadGeneration ||
            externalPluginActivationEpoch.current !== activationEpoch
        ) {
            return {
                status: 'failed',
                stage: 'load',
                reason: 'External plugin activation was superseded by a later unload',
            };
        }
        return activateExternalPlugin(input);
    }
    const reason = `${input.pluginId} is still unloading and did not finish; it was not reactivated.`;
    setActivationStatus(input.instanceId, 'error', reason);
    void pendingUnload.catch(() => reviveSlotAfterRejectedUnload(input.instanceId, input.pluginId, reason));
    logger.warn(`Failed to reactivate external plugin ${input.pluginId} for instance ${input.instanceId}: ${reason}`);
    return { status: 'failed', stage: 'load', reason };
}

type OvertakenActivation = ReturnType<typeof settleOvertakenActivation>;
type ActivationLoadIdentity = Parameters<typeof loadPlugin>[2];

type ActivationAttempt = {
    epoch: number;
    isCurrentActivation: () => boolean;
    holdsInstance: () => boolean;
    leftOnInstance: OvertakenExternalPluginActivation;
    restoredCarry?: CarriedExternalPluginState;
};

function reportSavedRestoreFailure(
    pluginId: string,
    instanceId: string,
    error: unknown
): ExternalPluginActivationResult {
    const reason = String(error);
    setActivationStatus(instanceId, 'error', activationFailureMessage(pluginId, reason));
    // Rejected bytes must remain in the project. The runtime's defaults are
    // not authoritative until it accepts a restore.
    markExternalPluginRestoreFailure(instanceId);
    logger.warn(`Failed to restore state for external plugin ${pluginId} instance ${instanceId}: ${reason}`);
    return { status: 'failed', stage: 'restore', reason };
}

function retryLoadedRestore(
    pluginId: string,
    instanceId: string,
    stateChunk: string,
    activationEpoch: number
): Promise<ExternalPluginActivationResult> {
    // A rebuild waits on the retry with the instance still loaded. A removal
    // that destroys or replaces the runtime drops the task with it.
    function retryHoldsInstance(): boolean {
        return externalPluginActivationTasks.get(instanceId) === restoreTask;
    }
    const restoreTask = restorePluginState(instanceId, stateChunk)
        .then((): ExternalPluginActivationResult => {
            if (!retryHoldsInstance()) {
                return SUPERSEDED_RESTORE;
            }
            setActivationStatus(instanceId, 'active');
            clearExternalPluginRestoreFailure(instanceId);
            return { status: 'active' };
        })
        .catch((error: unknown): ExternalPluginActivationResult => {
            if (!retryHoldsInstance()) {
                return SUPERSEDED_RESTORE;
            }
            return reportSavedRestoreFailure(pluginId, instanceId, error);
        })
        .then((outcome) => {
            settleActivationTask(instanceId, activationEpoch, outcome, restoreTask);
            return outcome;
        });
    externalPluginActivationTasks.set(instanceId, restoreTask);
    return restoreTask;
}

function prepareActivationProjection({ pluginId, instanceId, onLatencyMs }: ActivateExternalPluginInput): void {
    loadedExternalInstances.add(instanceId);
    loadedExternalInstancePluginIds.set(instanceId, pluginId);
    loadedExternalInstancePortableIds.delete(instanceId);
    setActivationStatus(instanceId, 'loading');

    // A plugin can emit parameter, tail, service or latency changes during its
    // first activation. Start the listeners before dispatching the native load.
    watchExternalPluginParameterEvents();
    watchExternalPluginParameterRescan();
    watchExternalPluginTail();
    watchExternalPluginService();
    if (onLatencyMs) {
        externalLatencyReporters.set(instanceId, onLatencyMs);
        watchExternalPluginLatency();
    }
}

function discardOutgoingSlot(instanceId: string, attempt: ActivationAttempt): void {
    if (!attempt.holdsInstance() || attempt.epoch !== externalPluginActivationEpoch.current) {
        return;
    }
    dropUnpublishedLoad(instanceId);
    externalPluginActivationStore.update((state) => {
        const current = state ?? defaultExternalPluginActivationState;
        const { [instanceId]: _outgoing, ...byInstanceId } = current.byInstanceId;
        return { ...current, byInstanceId };
    });
}

function retainUnpublishedLoad(
    { pluginId, instanceId }: ActivateExternalPluginInput,
    load: HeldPluginLoad,
    identity: ActivationLoadIdentity,
    attempt: ActivationAttempt
): ExternalPluginActivationResult {
    discardOutgoingSlot(instanceId, attempt);
    let witness: HostedAdoptionWitness | undefined;
    if (load.instance.disposition === 'adopted' && identity) {
        const { projectId, deviceId, stateChunk } = identity;
        witness = { projectId, deviceId, stateChunk, pluginId };
    }
    attempt.leftOnInstance = { left: 'unpublished-load', load, adoptedFor: witness };
    return SUPERSEDED_LOAD;
}

function settleLoadFailure(
    { pluginId, instanceId, reloadIdentity }: ActivateExternalPluginInput,
    attempt: ActivationAttempt,
    error: unknown,
    reason: string = String(error)
): ExternalPluginActivationResult {
    if (error === SUPERSEDED_HOSTED_ACTIVATION || (reloadIdentity && !reloadIdentity.isCurrent())) {
        discardOutgoingSlot(instanceId, attempt);
        attempt.leftOnInstance = { left: 'unpublished-load', load: null };
        return SUPERSEDED_LOAD;
    }
    const holdsInstance = attempt.holdsInstance();
    if (holdsInstance) {
        // A still-owned slot needs a load error if rebuild cleanup also fails.
        dropUnpublishedLoad(instanceId);
        setActivationStatus(instanceId, 'error', reason);
    }
    logger.warn(`Failed to load external plugin ${pluginId} for instance ${instanceId}: ${reason}`);
    if (holdsInstance && attempt.epoch !== externalPluginActivationEpoch.current) {
        attempt.leftOnInstance = { left: 'unpublished-load', load: null };
        return SUPERSEDED_LOAD;
    }
    return { status: 'failed', stage: 'load', reason };
}

function settleRefusedDeviceLoad(
    input: ActivateExternalPluginInput,
    attempt: ActivationAttempt,
    load: DevicePluginLoad,
    error: unknown
): ExternalPluginActivationResult {
    const reason = load.isScanned ? String(error) : pluginNotScannedMessage(input, String(error));
    return settleLoadFailure(input, attempt, error, reason);
}

function settleCarriedRestore(
    result: Awaited<ReturnType<typeof restoreCarriedState>>,
    carried: CarriedExternalPluginState,
    attempt: ActivationAttempt,
    attachment: ExternalPluginActivationResult
): ExternalPluginActivationResult | undefined {
    if (result === 'overtaken') {
        attempt.leftOnInstance = { left: 'accepted-carry', carried, attachment };
        return SUPERSEDED_RESTORE;
    }
    if (result === 'superseded') {
        return SUPERSEDED_RESTORE;
    }
    if (result === 'restored') {
        attempt.restoredCarry = carried;
        return attachment;
    }
    return undefined;
}

function settleInitialSavedRestoreFailure(
    { pluginId, instanceId }: ActivateExternalPluginInput,
    attempt: ActivationAttempt,
    error: unknown
): ExternalPluginActivationResult {
    if (!attempt.holdsInstance()) {
        return SUPERSEDED_RESTORE;
    }
    return reportSavedRestoreFailure(pluginId, instanceId, error);
}

async function runActivation(
    input: ActivateExternalPluginInput,
    previous: OvertakenActivation,
    attempt: ActivationAttempt
): Promise<ExternalPluginActivationResult> {
    const { pluginId, instanceId, stateChunk, reloadIdentity, onLatencyMs } = input;
    let attachment: ExternalPluginActivationResult;
    try {
        const identity = reloadIdentity && { ...reloadIdentity, stateChunk };
        const { heldLoad } = previous;
        const resolved = resolveDevicePluginLoad(input);
        const target = heldLoad ?? resolved;
        let loadPluginId = target.loadPluginId;
        let instance: PluginInstance;
        const retryBySecondId = (error: unknown): string | undefined => {
            const secondLoadId = readSecondLoadId(input, resolved, attempt);
            if (secondLoadId !== undefined) {
                logger.warn(`External plugin ${pluginId} did not load by its saved id: ${String(error)}`);
                loadPluginId = secondLoadId;
            }
            return secondLoadId;
        };
        try {
            const held = heldLoad?.instance ?? null;
            instance = await loadOrTakeHeldInstance(loadPluginId, instanceId, held, identity, retryBySecondId);
        } catch (error) {
            return settleRefusedDeviceLoad(input, attempt, resolved, error);
        }
        requireMatchingHeldAdoption(input, previous, identity, instance);
        if (!attempt.isCurrentActivation()) {
            const unpublished = { instance, loadPluginId, portableId: target.portableId };
            return retainUnpublishedLoad(input, unpublished, identity, attempt);
        }

        if (target.portableId !== undefined) {
            loadedExternalInstancePortableIds.set(instanceId, target.portableId);
        }
        attachment = publishLoadedInstance(pluginId, instanceId, instance, onLatencyMs);
        if (instance.disposition === 'adopted') {
            attempt.restoredCarry = takeCarriedState(instanceId, pluginId);
            clearExternalPluginRestoreFailure(instanceId);
            return attachment;
        }
    } catch (error) {
        return settleLoadFailure(input, attempt, error);
    }

    // Carry describes the plugin itself. A failed project restore leaves no
    // carry, and capture writes the same live state the carry would retain.
    const carried = takeCarriedState(instanceId, pluginId);
    if (carried !== undefined) {
        const result = await restoreCarriedState(instanceId, pluginId, carried, attempt);
        const outcome = settleCarriedRestore(result, carried, attempt, attachment);
        if (outcome !== undefined) {
            return outcome;
        }
    }

    if (!stateChunk) {
        return attachment;
    }
    // A new restore would queue behind the rebuild that is waiting on this activation.
    if (!attempt.isCurrentActivation()) {
        return SUPERSEDED_RESTORE;
    }
    try {
        await restorePluginState(instanceId, stateChunk);
        if (!attempt.holdsInstance()) {
            return SUPERSEDED_RESTORE;
        }
        clearExternalPluginRestoreFailure(instanceId);
        return attachment;
    } catch (error) {
        return settleInitialSavedRestoreFailure(input, attempt, error);
    }
}

function startActivation(
    input: ActivateExternalPluginInput,
    previous: OvertakenActivation,
    epoch: number
): Promise<ExternalPluginActivationResult> {
    const { instanceId, reloadIdentity } = input;
    prepareActivationProjection(input);

    function holdsInstance(): boolean {
        return externalPluginActivationTasks.get(instanceId) === activationTask;
    }

    // Retirement can forget an instance while the graph epoch is still
    // current, and a successor can already hold the same instance id.
    function isCurrentActivation(): boolean {
        return (
            epoch === externalPluginActivationEpoch.current &&
            holdsInstance() &&
            loadedExternalInstances.has(instanceId) &&
            (reloadIdentity?.isCurrent() ?? true)
        );
    }

    const attempt: ActivationAttempt = {
        epoch,
        isCurrentActivation,
        holdsInstance,
        leftOnInstance: { left: 'published' },
    };
    const activationTask = runActivation(input, previous, attempt).then((outcome) => {
        settleActivationTask(instanceId, epoch, outcome, activationTask);
        rememberOvertakenTask(instanceId, outcome, activationTask, attempt.leftOnInstance);
        if (attempt.restoredCarry !== undefined) {
            releaseConsumedCarry(instanceId, attempt.restoredCarry);
        }
        return outcome;
    });
    externalPluginActivationTasks.set(instanceId, activationTask);
    return activationTask;
}

/**
 * Instantiate a native plugin in the live audio graph and restore its persisted
 * state chunk — exactly once per graph generation. This is the single activation
 * entry point for both interactive adds and the project-open rebuild.
 *
 * Idempotent: a call for an instance already live returns immediately, so the
 * post-open rebuild and every Play/record (all route through `ensureTrackStrips`)
 * do not re-issue load/restore IPC for a plugin that is already loaded.
 *
 * The restore is queued immediately after instantiation on the same lifecycle
 * tail — it is NOT synchronized with the first audio block. A running native
 * engine can process a few default-state blocks before the restore IPC lands
 * (`add_hosted_plugin` enqueues to the RT ring before the restore command
 * returns); state converges to the saved chunk shortly after.
 */
export function activateExternalPlugin({
    pluginId,
    portableId,
    pluginName,
    instanceId,
    stateChunk,
    reloadIdentity,
    onLatencyMs,
}: ActivateExternalPluginInput): Promise<ExternalPluginActivationResult> {
    if (reloadIdentity && !reloadIdentity.isCurrent()) {
        return Promise.resolve(SUPERSEDED_LOAD);
    }
    const input = { pluginId, portableId, pluginName, instanceId, stateChunk, reloadIdentity, onLatencyMs };
    const rebuildCompletion = pluginLifecycleScheduler.currentRebuildCompletion();
    if (rebuildCompletion) {
        return rebuildCompletion.then(() => activateExternalPlugin(input));
    }
    const pendingUnload = pendingKeyedUnloads.get(instanceId);
    if (pendingUnload) {
        return activateAfterPendingUnload(input, pendingUnload);
    }
    const activationEpoch = externalPluginActivationEpoch.current;
    const previous = settleOvertakenActivation(instanceId);
    const activeTask = externalPluginActivationTasks.get(instanceId);
    if (activeTask) {
        return activeTask;
    }
    if (loadedExternalInstances.has(instanceId) && previous.heldLoad === null) {
        const priorOutcome = externalPluginActivationOutcomes.get(instanceId);
        if (stateChunk && (previous.chunkUnapplied || isRestoreFailure(priorOutcome))) {
            return retryLoadedRestore(pluginId, instanceId, stateChunk, activationEpoch);
        }
        return Promise.resolve(priorOutcome ?? { status: 'active' });
    }
    return startActivation(input, previous, activationEpoch);
}
