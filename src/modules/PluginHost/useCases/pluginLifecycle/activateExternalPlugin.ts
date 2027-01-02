import { logger } from '#/infra/logger/appLogger';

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

import { locallyEditedExternalInstances } from './acceptedExternalPluginStates';
import { activationFailureMessage } from './activationFailureMessage';
import { type CarriedExternalPluginState } from './carriedExternalPluginStates';
import { clearExternalPluginRestoreFailure } from './clearExternalPluginRestoreFailure';
import { clearExternalPluginSyncTracking } from './clearExternalPluginSyncTracking';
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
import { NO_ENGINE_MESSAGE } from './externalPluginNoEngineMessage';
import { externalPluginRemoteStateMessages } from './externalPluginRemoteStateMessages';
import { externalPluginRestoreFailures } from './externalPluginRestoreFailures';
import { externalPluginServiceMessages } from './externalPluginServiceMessages';
import { failureText } from './failureText';
import {
    loadedExternalInstancePluginIds,
    loadedExternalInstancePluginNames,
    loadedExternalInstancePortableIds,
    loadedExternalInstances,
} from './loadedExternalInstances';
import { loadOrTakeHeldInstance } from './loadOrTakeHeldInstance';
import { type loadPlugin, SUPERSEDED_HOSTED_ACTIVATION } from './loadPlugin';
import { markExternalPluginRestoreFailure } from './markExternalPluginRestoreFailure';
import { pendingKeyedUnloadGenerations, pendingKeyedUnloads } from './pendingKeyedUnloads';
import { PENDING_UNLOAD_WAIT_TIMEOUT_MS } from './pendingUnloadWaitTimeout';
import { pluginNotScannedMessage } from './pluginNotScannedMessage';
import { recordAcceptedExternalPluginState } from './recordAcceptedExternalPluginState';
import { releaseConsumedCarry } from './releaseConsumedCarry';
import { rememberOvertakenTask } from './rememberOvertakenTask';
import { requireMatchingHeldAdoption } from './requireMatchingHeldAdoption';
import { resolveDevicePluginLoad, type DevicePluginLoad } from './resolveDevicePluginLoad';
import { restoreCarriedForActivation } from './restoreCarriedForActivation';
import { restorePluginState } from './restorePluginState';
import { runWithSafeStartPluginLoadMarker } from './runWithSafeStartPluginLoadMarker';
import { pluginLifecycleScheduler } from './serializePluginLifecycle';
import { setExternalPluginEditorTouchActivation } from './setExternalPluginEditorTouchActivation';
import { settleActivationTask } from './settleActivationTask';
import { settleOvertakenActivation } from './settleOvertakenActivation';
import { SUPERSEDED_LOAD, SUPERSEDED_RESTORE } from './supersededActivationOutcomes';
import { tailRevisionsDuringLoad } from './tailRevisionsDuringLoad';
import { takeCarriedState } from './takeCarriedState';
import { toExternalPluginParameters } from './toExternalPluginParameters';
import { trySkipExternalPluginForSafeStart } from './trySkipExternalPluginForSafeStart';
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

function isRestoreFailure(outcome: ExternalPluginActivationResult | undefined): boolean {
    return outcome?.status === 'failed' && outcome.stage === 'restore';
}

/** What a capture writes beside this instance's state, when a scanned row supplied it. */
function recordLoadedPortableId(instanceId: string, portableId: string | undefined): void {
    if (portableId !== undefined) {
        loadedExternalInstancePortableIds.set(instanceId, portableId);
    }
}

/** Publish what a loaded instance reports about itself; answers the pending attachment when no engine took it. */
function publishLoadedInstance(
    pluginId: string,
    instanceId: string,
    instance: PluginInstance,
    onLatencyMs: ((latencyMs: number) => void) | undefined
): ExternalPluginActivationResult {
    setExternalPluginEditorTouchActivation(instanceId, instance.parameter_event_generation);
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
    const activeMessage =
        externalPluginServiceMessages.get(instanceId) ?? externalPluginRemoteStateMessages.get(instanceId)?.message;
    const shown = message ?? (status === 'active' ? activeMessage : undefined);
    writeActivationSlot(instanceId, shown ? { status, message: shown } : { status });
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
function loadedInstanceSlot(instanceId: string): ExternalPluginActivationStatus {
    const outcome = externalPluginActivationOutcomes.get(instanceId);
    if (outcome?.status === 'failed' && outcome.stage === 'restore' && externalPluginRestoreFailures.has(instanceId)) {
        const pluginName = loadedExternalInstancePluginNames.get(instanceId);
        return { status: 'error', message: activationFailureMessage(pluginName, outcome.reason) };
    }
    if (externalPluginParameterStore.value?.byInstanceId[instanceId]?.engineAttached === false) {
        return { status: 'active', message: NO_ENGINE_MESSAGE };
    }
    const message =
        externalPluginServiceMessages.get(instanceId) ?? externalPluginRemoteStateMessages.get(instanceId)?.message;
    return message ? { status: 'active', message } : { status: 'active' };
}

/**
 * The timeout error describes an unload still pending. One that then rejects leaves the instance
 * loaded and live, and a later activation of a loaded instance answers without writing its slot,
 * so the slot shows the instance as it now stands, unless another writer replaced the error since.
 */
function reviveSlotAfterRejectedUnload(instanceId: string, timeoutReason: string): void {
    if (activationSlot(instanceId)?.message !== timeoutReason || !loadedExternalInstances.has(instanceId)) {
        return;
    }
    writeActivationSlot(instanceId, loadedInstanceSlot(instanceId));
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
    const reason = `${input.pluginName ?? 'This plugin'} is still unloading and did not finish; it was not reactivated.`;
    setActivationStatus(input.instanceId, 'error', reason);
    void pendingUnload.catch(() => reviveSlotAfterRejectedUnload(input.instanceId, reason));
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
    error: unknown,
    stateChunk?: string
): ExternalPluginActivationResult {
    const reason = failureText(error);
    const pluginName = loadedExternalInstancePluginNames.get(instanceId);
    setActivationStatus(instanceId, 'error', activationFailureMessage(pluginName, reason));
    // Rejected bytes must remain in the project. The runtime's defaults are
    // not authoritative until it accepts a restore.
    markExternalPluginRestoreFailure(instanceId, stateChunk);
    logger.warn(`Failed to restore state for external plugin ${pluginId} instance ${instanceId}: ${reason}`, error);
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
            recordAcceptedExternalPluginState(instanceId, stateChunk);
            return { status: 'active' };
        })
        .catch((error: unknown): ExternalPluginActivationResult => {
            if (!retryHoldsInstance()) {
                return SUPERSEDED_RESTORE;
            }
            return reportSavedRestoreFailure(pluginId, instanceId, error, stateChunk);
        })
        .then((outcome) => {
            settleActivationTask(instanceId, activationEpoch, outcome, restoreTask);
            return outcome;
        });
    externalPluginActivationTasks.set(instanceId, restoreTask);
    return restoreTask;
}

function prepareActivationProjection({
    pluginId,
    pluginName,
    instanceId,
    onLatencyMs,
}: ActivateExternalPluginInput): void {
    setExternalPluginEditorTouchActivation(instanceId, undefined);
    loadedExternalInstances.add(instanceId);
    loadedExternalInstancePluginIds.set(instanceId, pluginId);
    if (pluginName === undefined) {
        loadedExternalInstancePluginNames.delete(instanceId);
    } else {
        loadedExternalInstancePluginNames.set(instanceId, pluginName);
    }
    loadedExternalInstancePortableIds.delete(instanceId);
    clearExternalPluginSyncTracking(instanceId);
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
    { pluginId, pluginName, instanceId, reloadIdentity }: ActivateExternalPluginInput,
    attempt: ActivationAttempt,
    error: unknown,
    reason: string = failureText(error)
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
        setActivationStatus(instanceId, 'error', activationFailureMessage(pluginName, reason));
    }
    logger.warn(`Failed to load external plugin ${pluginId} for instance ${instanceId}: ${failureText(error)}`, error);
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
    const nativeReason = failureText(error);
    const reason = load.isScanned ? nativeReason : pluginNotScannedMessage(input, nativeReason);
    return settleLoadFailure(input, attempt, error, reason);
}

function settleAdoptedInstance(
    input: ActivateExternalPluginInput,
    loaded: HeldPluginLoad,
    attempt: ActivationAttempt,
    attachment: ExternalPluginActivationResult
): ExternalPluginActivationResult {
    const { instanceId, stateChunk } = input;
    attempt.restoredCarry = takeCarriedState(instanceId, input, loaded);
    clearExternalPluginRestoreFailure(instanceId);
    if (attempt.restoredCarry !== undefined) {
        locallyEditedExternalInstances.add(instanceId);
    } else if (stateChunk) {
        recordAcceptedExternalPluginState(instanceId, stateChunk);
    }
    return attachment;
}

function settleInitialSavedRestoreFailure(
    { pluginId, instanceId, stateChunk }: ActivateExternalPluginInput,
    attempt: ActivationAttempt,
    error: unknown
): ExternalPluginActivationResult {
    if (!attempt.holdsInstance()) {
        return SUPERSEDED_RESTORE;
    }
    return reportSavedRestoreFailure(pluginId, instanceId, error, stateChunk);
}

async function runActivation(
    input: ActivateExternalPluginInput,
    previous: OvertakenActivation,
    attempt: ActivationAttempt,
    beforeLoad?: () => Promise<void> | undefined
): Promise<ExternalPluginActivationResult> {
    const { pluginId, instanceId, stateChunk, reloadIdentity, onLatencyMs } = input;
    let attachment: ExternalPluginActivationResult;
    let loaded: HeldPluginLoad;
    try {
        const identity = reloadIdentity && { ...reloadIdentity, stateChunk };
        const { heldLoad } = previous;
        const resolved = resolveDevicePluginLoad(input);
        try {
            loaded = await loadOrTakeHeldInstance({
                device: input,
                load: resolved,
                heldLoad,
                identity,
                isCurrentActivation: attempt.isCurrentActivation,
                beforeLoad,
            });
        } catch (error) {
            return settleRefusedDeviceLoad(input, attempt, resolved, error);
        }
        const { instance } = loaded;
        requireMatchingHeldAdoption(input, previous, identity, instance);
        if (!attempt.isCurrentActivation()) {
            return retainUnpublishedLoad(input, loaded, identity, attempt);
        }

        recordLoadedPortableId(instanceId, loaded.portableId);
        attachment = publishLoadedInstance(pluginId, instanceId, instance, onLatencyMs);
        if (instance.disposition === 'adopted') {
            return settleAdoptedInstance(input, loaded, attempt, attachment);
        }
    } catch (error) {
        return settleLoadFailure(input, attempt, error);
    }

    // Carry describes the plugin itself. A failed project restore leaves no
    // carry, and capture writes the same live state the carry would retain.
    const carried = takeCarriedState(instanceId, input, loaded);
    if (carried !== undefined) {
        const carriedOutcome = await restoreCarriedForActivation(input, carried, attempt, attachment);
        if (carriedOutcome !== undefined) {
            return carriedOutcome;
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
        recordAcceptedExternalPluginState(instanceId, stateChunk);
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
    const activationTask = runWithSafeStartPluginLoadMarker(input, (beforeLoad) => runActivation(input, previous, attempt, beforeLoad)).then((outcome) => {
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
    const skipped = trySkipExternalPluginForSafeStart({ instanceId, pluginId });
    if (skipped) {
        return Promise.resolve(skipped);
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
