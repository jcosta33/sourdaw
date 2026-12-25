import { logger } from '#/infra/logger/appLogger';
import { base64ToBytes, bytesToBase64 } from '#/utils/base64';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { getPluginState } from '../../repositories/pluginBridge/getPluginState';
import { setPluginState } from '../../repositories/pluginBridge/setPluginState';
import {
    defaultExternalPluginActivationState,
    externalPluginActivationStore,
    type ExternalPluginActivationStatus,
} from '../../stores/externalPluginActivationStore';
import { externalPluginParameterStore } from '../../stores/externalPluginParameterStore';

import {
    acceptedExternalPluginStates,
    failedExternalPluginRestoreChunks,
    locallyEditedExternalInstances,
} from './acceptedExternalPluginStates';
import { activationFailureMessage } from './activationFailureMessage';
import { clearExternalPluginRemoteStateNotice } from './clearExternalPluginRemoteStateNotice';
import { clearExternalPluginRestoreFailure } from './clearExternalPluginRestoreFailure';
import {
    externalPluginActivationEpoch,
    externalPluginActivationOutcomes,
    externalPluginActivationTasks,
} from './externalPluginActivationTasks';
import { NO_ENGINE_MESSAGE } from './externalPluginNoEngineMessage';
import { externalPluginRemoteStateMessages } from './externalPluginRemoteStateMessages';
import { externalPluginRestoreFailures } from './externalPluginRestoreFailures';
import { externalPluginServiceMessages } from './externalPluginServiceMessages';
import { externalPluginStateCaptureAuthority } from './externalPluginStateCaptureAuthority';
import { failureText } from './failureText';
import { loadedExternalInstancePluginNames, loadedExternalInstances } from './loadedExternalInstances';
import { markExternalPluginRestoreFailure } from './markExternalPluginRestoreFailure';
import { recordAcceptedExternalPluginState } from './recordAcceptedExternalPluginState';
import { refreshExternalPluginParameters } from './refreshExternalPluginParameters';
import { serializePluginLifecycle } from './serializePluginLifecycle';

type ReconcileExternalPluginStateInput = {
    instanceId: string;
    pluginId: string;
    pluginName?: string;
    stateChunk: string;
    isCurrentStateChunk?: () => boolean;
};

type ReconcileExternalPluginStateResult =
    'already-current' | 'applied' | 'conflict' | 'not-applied' | 'restore-failed' | 'not-loaded' | 'superseded';

const CONFLICT_MESSAGE = 'Collaborator update not applied — local edits in this plugin differ.';
const UNREADABLE_MESSAGE = 'Collaborator update not applied — plugin state could not be read.';

function writeSlot(instanceId: string, slot: ExternalPluginActivationStatus): void {
    externalPluginActivationStore.update((state) => {
        const current = state ?? defaultExternalPluginActivationState;
        return { ...current, byInstanceId: { ...current.byInstanceId, [instanceId]: slot } };
    });
}

function activeSlotAfterRestore(instanceId: string): ExternalPluginActivationStatus {
    if (externalPluginParameterStore.value?.byInstanceId[instanceId]?.engineAttached === false) {
        return { status: 'active', message: NO_ENGINE_MESSAGE };
    }
    const serviceMessage = externalPluginServiceMessages.get(instanceId);
    return serviceMessage ? { status: 'active', message: serviceMessage } : { status: 'active' };
}

function isSameGenerationChunk(
    entry: Readonly<{ stateChunk: string; authorityToken: object }> | undefined,
    token: object,
    stateChunk: string
): boolean {
    return entry?.authorityToken === token && entry.stateChunk === stateChunk;
}

function isConflictNoticeForChunk(
    entry: Readonly<{ stateChunk: string; authorityToken: object; outcome: 'conflict' | 'not-applied' }> | undefined,
    token: object,
    stateChunk: string
): boolean {
    return entry?.outcome === 'conflict' && isSameGenerationChunk(entry, token, stateChunk);
}

type ReconcileContext = Readonly<{
    instanceId: string;
    pluginId: string;
    displayName: string;
    stateChunk: string;
    epoch: number;
    token: object;
}>;

function fastPathOutcome(
    instanceId: string,
    token: object,
    stateChunk: string
): 'already-current' | 'conflict' | 'restore-failed' | undefined {
    if (externalPluginRestoreFailures.has(instanceId)) {
        return isSameGenerationChunk(failedExternalPluginRestoreChunks.get(instanceId), token, stateChunk)
            ? 'restore-failed'
            : undefined;
    }
    if (isSameGenerationChunk(acceptedExternalPluginStates.get(instanceId), token, stateChunk)) {
        clearExternalPluginRemoteStateNotice(instanceId);
        return 'already-current';
    }
    if (isConflictNoticeForChunk(externalPluginRemoteStateMessages.get(instanceId), token, stateChunk)) {
        return 'conflict';
    }
    return undefined;
}

function isInstanceStillOwned(instanceId: string, epoch: number): boolean {
    return externalPluginActivationEpoch.current === epoch && loadedExternalInstances.has(instanceId);
}

function isReadStillCurrent(context: ReconcileContext, isChunkCurrent: () => boolean): boolean {
    return (
        isInstanceStillOwned(context.instanceId, context.epoch) &&
        !externalPluginActivationTasks.has(context.instanceId) &&
        externalPluginStateCaptureAuthority.isCurrent(context.instanceId, context.token) &&
        isChunkCurrent()
    );
}

function writeRemoteNotice(context: ReconcileContext, message: string, outcome: 'conflict' | 'not-applied'): void {
    const { instanceId, pluginId, displayName, stateChunk, token } = context;
    const previous = externalPluginRemoteStateMessages.get(instanceId);
    const alreadyWarned = isSameGenerationChunk(previous, token, stateChunk);
    externalPluginRemoteStateMessages.set(instanceId, { stateChunk, authorityToken: token, message, outcome });

    const entry = externalPluginActivationStore.value?.byInstanceId[instanceId];
    if (entry?.status === 'active' && (entry.message === undefined || entry.message === previous?.message)) {
        writeSlot(instanceId, { status: 'active', message });
    }

    if (!alreadyWarned) {
        logger.warn(`External plugin ${pluginId} instance ${instanceId}: ${message}`);
        notifyUser(`${displayName}: ${message}`, 'warning');
    }
}

async function applyIncomingChunk(context: ReconcileContext): Promise<ReconcileExternalPluginStateResult> {
    const { instanceId, pluginId, displayName, stateChunk, epoch } = context;
    const hadRestoreFailure = externalPluginRestoreFailures.has(instanceId);
    externalPluginStateCaptureAuthority.invalidate(instanceId);
    const applyToken = externalPluginStateCaptureAuthority.current(instanceId);

    function isApplyStillCurrent(): boolean {
        return (
            isInstanceStillOwned(instanceId, epoch) &&
            !externalPluginActivationTasks.has(instanceId) &&
            externalPluginStateCaptureAuthority.isCurrent(instanceId, applyToken)
        );
    }

    try {
        await setPluginState(instanceId, base64ToBytes(stateChunk));
    } catch (error) {
        if (!isApplyStillCurrent()) {
            return 'superseded';
        }
        const reason = failureText(error);
        const message = activationFailureMessage(displayName, reason);
        markExternalPluginRestoreFailure(instanceId, stateChunk);
        externalPluginActivationOutcomes.set(instanceId, { status: 'failed', stage: 'restore', reason });
        writeSlot(instanceId, { status: 'error', message });
        logger.warn(
            `Failed to apply collaborator state for external plugin ${pluginId} instance ${instanceId}: ${reason}`,
            error
        );
        notifyUser(`${displayName}: Collaborator update could not be applied — ${message}`, 'warning');
        return 'restore-failed';
    }

    if (!isApplyStillCurrent()) {
        return 'superseded';
    }

    if (hadRestoreFailure) {
        clearExternalPluginRestoreFailure(instanceId);
        const engineAttached = externalPluginParameterStore.value?.byInstanceId[instanceId]?.engineAttached;
        if (engineAttached === false) {
            externalPluginActivationOutcomes.set(instanceId, { status: 'active', attachment: 'pending' });
        } else {
            externalPluginActivationOutcomes.set(instanceId, { status: 'active' });
        }
        if (externalPluginActivationStore.value?.byInstanceId[instanceId]?.status === 'error') {
            writeSlot(instanceId, activeSlotAfterRestore(instanceId));
        }
        recordAcceptedExternalPluginState(
            instanceId,
            stateChunk,
            externalPluginStateCaptureAuthority.current(instanceId)
        );
    } else {
        recordAcceptedExternalPluginState(instanceId, stateChunk, applyToken);
    }

    void refreshExternalPluginParameters(instanceId);
    return 'applied';
}

function reconcileLiveChunk(context: ReconcileContext, bytes: Uint8Array): Promise<ReconcileExternalPluginStateResult> {
    const { instanceId, stateChunk, token } = context;
    const liveChunk = bytes.length > 0 ? bytesToBase64(bytes) : '';
    if (liveChunk === stateChunk) {
        recordAcceptedExternalPluginState(instanceId, stateChunk, token);
        return Promise.resolve('already-current');
    }

    const accepted = acceptedExternalPluginStates.get(instanceId);
    const acceptedChunk = accepted?.authorityToken === token ? accepted.stateChunk : undefined;
    const untouched =
        acceptedChunk !== undefined ? liveChunk === acceptedChunk : !locallyEditedExternalInstances.has(instanceId);

    if (untouched) {
        return applyIncomingChunk(context);
    }

    writeRemoteNotice(context, CONFLICT_MESSAGE, 'conflict');
    return Promise.resolve('conflict');
}

async function reconcileInsideLifecycle(
    input: ReconcileExternalPluginStateInput,
    isChunkCurrent: () => boolean
): Promise<ReconcileExternalPluginStateResult> {
    const { instanceId, pluginId, pluginName, stateChunk } = input;
    const epoch = externalPluginActivationEpoch.current;
    if (!isChunkCurrent() || externalPluginActivationTasks.has(instanceId)) {
        return 'superseded';
    }
    if (!loadedExternalInstances.has(instanceId)) {
        return 'not-loaded';
    }

    const token = externalPluginStateCaptureAuthority.current(instanceId);
    const shortcut = fastPathOutcome(instanceId, token, stateChunk);
    if (shortcut !== undefined) {
        return shortcut;
    }

    const context: ReconcileContext = {
        instanceId,
        pluginId,
        displayName: pluginName ?? loadedExternalInstancePluginNames.get(instanceId) ?? pluginId,
        stateChunk,
        epoch,
        token,
    };

    if (externalPluginRestoreFailures.has(instanceId)) {
        return applyIncomingChunk(context);
    }

    let bytes: Uint8Array;
    try {
        bytes = await getPluginState(instanceId);
    } catch {
        if (!isReadStillCurrent(context, isChunkCurrent)) {
            return 'superseded';
        }
        writeRemoteNotice(context, UNREADABLE_MESSAGE, 'not-applied');
        return 'not-applied';
    }

    if (!isReadStillCurrent(context, isChunkCurrent)) {
        return 'superseded';
    }

    return reconcileLiveChunk(context, bytes);
}

/**
 * Reconcile a collaborator's received `externalStateChunk` with a loaded native
 * plugin instance. Untouched instances apply the incoming chunk and advance the
 * accepted baseline; locally edited or unreadable instances keep their current
 * host state, surface a slot notice, and warn once per chunk and generation.
 */
export async function reconcileExternalPluginState(
    input: ReconcileExternalPluginStateInput
): Promise<ReconcileExternalPluginStateResult> {
    const { instanceId, stateChunk, isCurrentStateChunk } = input;
    if (!stateChunk) {
        clearExternalPluginRemoteStateNotice(instanceId);
        return 'already-current';
    }

    function isChunkCurrent(): boolean {
        return isCurrentStateChunk?.() ?? true;
    }

    const pendingActivation = externalPluginActivationTasks.get(instanceId);
    if (pendingActivation) {
        // Ordering only: the activation's own outcome stays its caller's.
        await Promise.allSettled([pendingActivation]);
        if (!isChunkCurrent()) {
            return 'superseded';
        }
    }

    if (!loadedExternalInstances.has(instanceId)) {
        return 'not-loaded';
    }

    const shortcut = fastPathOutcome(instanceId, externalPluginStateCaptureAuthority.current(instanceId), stateChunk);
    if (shortcut !== undefined) {
        return shortcut;
    }

    return serializePluginLifecycle(instanceId, () => reconcileInsideLifecycle(input, isChunkCurrent));
}
