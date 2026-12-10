import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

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
    type HostedAdoptionWitness,
    type OvertakenExternalPluginActivation,
} from './externalPluginActivationTasks';
import { externalPluginRestoreFailures } from './externalPluginRestoreFailures';
import { externalPluginServiceMessages } from './externalPluginServiceMessages';
import { loadedExternalInstancePluginIds, loadedExternalInstances } from './loadedExternalInstances';
import { loadPlugin, SUPERSEDED_HOSTED_ACTIVATION } from './loadPlugin';
import { markExternalPluginRestoreFailure } from './markExternalPluginRestoreFailure';
import { pendingKeyedUnloadGenerations, pendingKeyedUnloads } from './pendingKeyedUnloads';
import { PENDING_UNLOAD_WAIT_TIMEOUT_MS } from './pendingUnloadWaitTimeout';
import { releaseConsumedCarry } from './releaseConsumedCarry';
import { rememberOvertakenTask } from './rememberOvertakenTask';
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
    pluginId: string;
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
    identity: Parameters<typeof loadPlugin>[2]
): Promise<PluginInstance> {
    if (heldInstance !== null) {
        return heldInstance;
    }
    return loadPlugin(pluginId, instanceId, identity);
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
 * same plugin. Every activation advances the slot here, carry or not, so a
 * teardown read from before this activation cannot plant a carry on the
 * instance it brings back.
 */
function takeCarriedState(instanceId: string, pluginId: string): CarriedExternalPluginState | undefined {
    carriedExternalPluginStateFence.advanceSlot(instanceId);
    const carried = carriedExternalPluginStates.get(instanceId);
    if (carried === undefined) {
        return undefined;
    }
    if (carried.pluginId !== pluginId) {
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
    instanceId,
    stateChunk,
    reloadIdentity,
    onLatencyMs,
}: ActivateExternalPluginInput): Promise<ExternalPluginActivationResult> {
    if (reloadIdentity && !reloadIdentity.isCurrent()) {
        return Promise.resolve(SUPERSEDED_LOAD);
    }
    const rebuildCompletion = pluginLifecycleScheduler.currentRebuildCompletion();
    if (rebuildCompletion) {
        return rebuildCompletion.then(() =>
            activateExternalPlugin({
                pluginId,
                instanceId,
                stateChunk,
                reloadIdentity,
                onLatencyMs,
            })
        );
    }
    const pendingUnload = pendingKeyedUnloads.get(instanceId);
    if (pendingUnload) {
        return activateAfterPendingUnload(
            { pluginId, instanceId, stateChunk, reloadIdentity, onLatencyMs },
            pendingUnload
        );
    }
    const activationEpoch = externalPluginActivationEpoch.current;
    const { heldInstance, adoptedFor, chunkUnapplied } = settleOvertakenActivation(instanceId);
    const activeTask = externalPluginActivationTasks.get(instanceId);
    if (activeTask) {
        return activeTask;
    }
    if (loadedExternalInstances.has(instanceId) && heldInstance === null) {
        const priorOutcome = externalPluginActivationOutcomes.get(instanceId);
        if (stateChunk && (chunkUnapplied || isRestoreFailure(priorOutcome))) {
            // Every teardown that destroys or replaces the instance drops this task with it. A rebuild
            // or session retirement ends the graph generation but waits on this retry with the
            // instance still loaded, so its outcome still describes the instance the rebuild reads.
            function retryHoldsInstance(): boolean {
                return externalPluginActivationTasks.get(instanceId) === restoreTask;
            }
            const restoreTask = restorePluginState(instanceId, stateChunk)
                .then((): ExternalPluginActivationResult => {
                    if (!retryHoldsInstance()) {
                        return SUPERSEDED_RESTORE;
                    }
                    setActivationStatus(instanceId, 'active');
                    // The saved chunk is in the plugin again, so what it reports
                    // over get-state is authoritative state.
                    clearExternalPluginRestoreFailure(instanceId);
                    return { status: 'active' };
                })
                .catch((error: unknown): ExternalPluginActivationResult => {
                    if (!retryHoldsInstance()) {
                        return SUPERSEDED_RESTORE;
                    }
                    const reason = String(error);
                    setActivationStatus(instanceId, 'error', activationFailureMessage(pluginId, reason));
                    // The plugin rejected the chunk and holds its defaults; its
                    // runtime state must not reach a save until real state
                    // exists again.
                    markExternalPluginRestoreFailure(instanceId);
                    logger.warn(
                        `Failed to restore state for external plugin ${pluginId} instance ${instanceId}: ${reason}`
                    );
                    return { status: 'failed', stage: 'restore', reason };
                })
                .then((outcome) => {
                    settleActivationTask(instanceId, activationEpoch, outcome, restoreTask);
                    return outcome;
                });
            externalPluginActivationTasks.set(instanceId, restoreTask);
            return restoreTask;
        }
        return Promise.resolve(priorOutcome ?? { status: 'active' });
    }
    loadedExternalInstances.add(instanceId);
    loadedExternalInstancePluginIds.set(instanceId, pluginId);
    setActivationStatus(instanceId, 'loading');

    // Start before the load, for the same reason the latency sink is registered
    // before it: a plugin that opens its editor and is ridden during its own
    // first activation must not edit into a subscription that is not up yet.
    // Both are unconditional — every hosted plugin can be edited in its own
    // editor, and both subscriptions are one listener for the whole session.
    watchExternalPluginParameterEvents();
    watchExternalPluginParameterRescan();
    // Before the load for the same reason: a plugin that lengthens its tail
    // while it first activates must find the subscription already up.
    watchExternalPluginTail();
    // And a plugin the host takes out of service on its first block.
    watchExternalPluginService();

    if (onLatencyMs) {
        // Register before the load so a latency change the plugin flags during
        // its very first activation still finds a sink, and make sure the single
        // push subscription is running.
        externalLatencyReporters.set(instanceId, onLatencyMs);
        watchExternalPluginLatency();
    }

    // Engine retirement can forget this task without ending the graph
    // generation, and a successor can already hold the same instance ID.
    function isCurrentActivation(): boolean {
        return (
            activationEpoch === externalPluginActivationEpoch.current &&
            externalPluginActivationTasks.get(instanceId) === activationTask &&
            loadedExternalInstances.has(instanceId) &&
            (reloadIdentity?.isCurrent() ?? true)
        );
    }

    // The project chunk's restore settles on the instance whatever the epoch: a rebuild or session
    // retirement waits on this activation with the instance still loaded and reads its marker,
    // while every teardown that destroys or replaces the instance drops this task with it.
    function activationHoldsInstance(): boolean {
        return externalPluginActivationTasks.get(instanceId) === activationTask;
    }

    function discardOutgoingSlot(): void {
        if (!activationHoldsInstance() || activationEpoch !== externalPluginActivationEpoch.current) {
            return;
        }
        dropUnpublishedLoad(instanceId);
        externalPluginActivationStore.update((state) => {
            const current = state ?? defaultExternalPluginActivationState;
            const byInstanceId = { ...current.byInstanceId };
            delete byInstanceId[instanceId];
            return { ...current, byInstanceId };
        });
    }

    const activationGuards = { isCurrentActivation, holdsInstance: activationHoldsInstance };
    let restoredCarry: CarriedExternalPluginState | undefined;
    // What this activation has left on the instance, should a rebuild overtake it.
    let leftOnInstance: OvertakenExternalPluginActivation = { left: 'published' };
    const activationTask = (async (): Promise<ExternalPluginActivationResult> => {
        let attachment: ExternalPluginActivationResult;
        try {
            const identity = reloadIdentity && { ...reloadIdentity, stateChunk };
            const instance = await loadOrTakeHeldInstance(pluginId, instanceId, heldInstance, identity);
            if (
                heldInstance !== null &&
                instance.disposition === 'adopted' &&
                (!adoptedFor ||
                    !identity ||
                    adoptedFor.projectId !== identity.projectId ||
                    adoptedFor.deviceId !== identity.deviceId ||
                    adoptedFor.stateChunk !== identity.stateChunk ||
                    instance.instance_id !== instanceId ||
                    instance.plugin_id !== pluginId)
            ) {
                throw new Error('The saved plugin identity changed during recovery.');
            }
            if (!isCurrentActivation()) {
                // A rebuild still owns the handoff only if it moved the epoch.
                discardOutgoingSlot();
                let witness: HostedAdoptionWitness | undefined;
                if (instance.disposition === 'adopted' && identity) {
                    witness = { projectId: identity.projectId, deviceId: identity.deviceId, stateChunk };
                }
                leftOnInstance = { left: 'unpublished-load', instance, adoptedFor: witness };
                return SUPERSEDED_LOAD;
            }
            attachment = publishLoadedInstance(pluginId, instanceId, instance, onLatencyMs);
            if (instance.disposition === 'adopted') {
                restoredCarry = takeCarriedState(instanceId, pluginId);
                clearExternalPluginRestoreFailure(instanceId);
                return attachment;
            }
        } catch (error) {
            if (error === SUPERSEDED_HOSTED_ACTIVATION || (reloadIdentity && !reloadIdentity.isCurrent())) {
                discardOutgoingSlot();
                leftOnInstance = { left: 'unpublished-load', instance: null };
                return SUPERSEDED_LOAD;
            }
            const reason = String(error);
            const holdsInstance = activationHoldsInstance();
            if (holdsInstance) {
                // An overtaken load whose task still holds the id never loaded natively, so dropping
                // its unpublished entry lets a queued removal or rebuild see it unloaded; a let-go load
                // whose task was cleared or replaced leaves a successor's entries and slot alone.
                dropUnpublishedLoad(instanceId);
                // A load a rebuild overtook writes the slot too: the rebuild's clear erases it, and a rebuild
                // whose unload rejects never clears, which would leave the slot loading with no message.
                setActivationStatus(instanceId, 'error', reason);
            }
            logger.warn(`Failed to load external plugin ${pluginId} for instance ${instanceId}: ${reason}`);
            // A load a rebuild overtook still holds its task, so it answers superseded and keeps
            // the task for reads and the next activation (if the rebuild's unload rejects); a load
            // whose task a teardown or successor took over reports its own failure.
            if (holdsInstance && activationEpoch !== externalPluginActivationEpoch.current) {
                leftOnInstance = { left: 'unpublished-load', instance: null };
                return SUPERSEDED_LOAD;
            }
            return { status: 'failed', stage: 'load', reason };
        }

        // No base-chunk check against the project chunk is needed: project
        // state changes under a live instance only through a `replacement`,
        // offered only while a failed-restore marker stands, and a marked
        // instance is never carried; a capture writes the live state itself.
        const carried = takeCarriedState(instanceId, pluginId);
        if (carried !== undefined) {
            const carriedRestore = await restoreCarriedState(instanceId, pluginId, carried, activationGuards);
            if (carriedRestore === 'overtaken') {
                leftOnInstance = { left: 'accepted-carry', carried, attachment };
                return SUPERSEDED_RESTORE;
            }
            if (carriedRestore === 'superseded') {
                return SUPERSEDED_RESTORE;
            }
            if (carriedRestore === 'restored') {
                restoredCarry = carried;
                return attachment;
            }
        }

        if (!stateChunk) {
            return attachment;
        }
        // A rebuild that began before this restore was issued: it could only run after the generation
        // ends, queued behind the fence that is waiting on this activation.
        if (!isCurrentActivation()) {
            return SUPERSEDED_RESTORE;
        }
        try {
            await restorePluginState(instanceId, stateChunk);
            if (!activationHoldsInstance()) {
                return SUPERSEDED_RESTORE;
            }
            // The saved chunk is in the plugin again, so what it reports over
            // get-state is authoritative state.
            clearExternalPluginRestoreFailure(instanceId);
            return attachment;
        } catch (error) {
            // A teardown that overtook the load owns the instance now, and a newer activation may hold
            // the same id: this restore's outcome is no longer this instance's state.
            if (!activationHoldsInstance()) {
                return SUPERSEDED_RESTORE;
            }
            // Restore failure must not reload: the instance is loaded, so keep the
            // guard and only log — a later rebuild should not re-instantiate it.
            setActivationStatus(instanceId, 'error', activationFailureMessage(pluginId, String(error)));
            // The plugin rejected the chunk and holds its defaults; its runtime
            // state must not reach a save until real state exists again.
            markExternalPluginRestoreFailure(instanceId);
            logger.warn(
                `Failed to restore state for external plugin ${pluginId} instance ${instanceId}: ${String(error)}`
            );
            return { status: 'failed', stage: 'restore', reason: String(error) };
        }
    })().then((outcome) => {
        settleActivationTask(instanceId, activationEpoch, outcome, activationTask);
        rememberOvertakenTask(instanceId, outcome, activationTask, leftOnInstance);
        if (restoredCarry !== undefined) {
            releaseConsumedCarry(instanceId, restoredCarry);
        }
        return outcome;
    });
    externalPluginActivationTasks.set(instanceId, activationTask);
    return activationTask;
}
