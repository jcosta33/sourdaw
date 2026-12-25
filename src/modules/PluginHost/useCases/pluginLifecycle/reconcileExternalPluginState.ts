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

/**
 * Reconcile a collaborator's received `externalStateChunk` with a loaded native
 * plugin instance. Untouched instances apply the incoming chunk and advance the
 * accepted baseline; locally edited or unreadable instances keep their current
 * host state, surface a slot notice, and warn once per chunk and generation.
 */
export async function reconcileExternalPluginState({
    instanceId,
    pluginId,
    pluginName,
    stateChunk,
    isCurrentStateChunk,
}: ReconcileExternalPluginStateInput): Promise<ReconcileExternalPluginStateResult> {
    if (!stateChunk) {
        clearExternalPluginRemoteStateNotice(instanceId);
        return 'already-current';
    }

    const isChunkCurrent = () => isCurrentStateChunk?.() ?? true;

    const pendingActivation = externalPluginActivationTasks.get(instanceId);
    if (pendingActivation) {
        await pendingActivation.catch(() => undefined);
        if (!isChunkCurrent()) {
            return 'superseded';
        }
    }

    if (!loadedExternalInstances.has(instanceId)) {
        return 'not-loaded';
    }

    const initialToken = externalPluginStateCaptureAuthority.current(instanceId);
    if (!externalPluginRestoreFailures.has(instanceId)) {
        if (isSameGenerationChunk(acceptedExternalPluginStates.get(instanceId), initialToken, stateChunk)) {
            clearExternalPluginRemoteStateNotice(instanceId);
            return 'already-current';
        }
        if (isConflictNoticeForChunk(externalPluginRemoteStateMessages.get(instanceId), initialToken, stateChunk)) {
            return 'conflict';
        }
    } else if (isSameGenerationChunk(failedExternalPluginRestoreChunks.get(instanceId), initialToken, stateChunk)) {
        return 'restore-failed';
    }

    return serializePluginLifecycle(instanceId, async (): Promise<ReconcileExternalPluginStateResult> => {
        const epoch = externalPluginActivationEpoch.current;
        if (!isChunkCurrent()) {
            return 'superseded';
        }
        if (!loadedExternalInstances.has(instanceId)) {
            return 'not-loaded';
        }
        if (externalPluginActivationTasks.has(instanceId)) {
            return 'superseded';
        }

        const token = externalPluginStateCaptureAuthority.current(instanceId);
        if (!externalPluginRestoreFailures.has(instanceId)) {
            if (isSameGenerationChunk(acceptedExternalPluginStates.get(instanceId), token, stateChunk)) {
                clearExternalPluginRemoteStateNotice(instanceId);
                return 'already-current';
            }
            if (isConflictNoticeForChunk(externalPluginRemoteStateMessages.get(instanceId), token, stateChunk)) {
                return 'conflict';
            }
        } else if (isSameGenerationChunk(failedExternalPluginRestoreChunks.get(instanceId), token, stateChunk)) {
            return 'restore-failed';
        }

        const displayName = pluginName ?? loadedExternalInstancePluginNames.get(instanceId) ?? pluginId;

        const isStillOwned = (): boolean =>
            externalPluginActivationEpoch.current === epoch && loadedExternalInstances.has(instanceId);

        const writeRemoteNotice = (message: string, outcome: 'conflict' | 'not-applied'): void => {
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
        };

        const applyIncomingChunk = async (): Promise<ReconcileExternalPluginStateResult> => {
            const hadRestoreFailure = externalPluginRestoreFailures.has(instanceId);
            externalPluginStateCaptureAuthority.invalidate(instanceId);
            const applyToken = externalPluginStateCaptureAuthority.current(instanceId);
            const isApplyStillCurrent = (): boolean =>
                isStillOwned() &&
                !externalPluginActivationTasks.has(instanceId) &&
                externalPluginStateCaptureAuthority.isCurrent(instanceId, applyToken);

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
                externalPluginActivationOutcomes.set(
                    instanceId,
                    externalPluginParameterStore.value?.byInstanceId[instanceId]?.engineAttached === false
                        ? { status: 'active', attachment: 'pending' }
                        : { status: 'active' }
                );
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
        };

        if (externalPluginRestoreFailures.has(instanceId)) {
            return applyIncomingChunk();
        }

        let bytes: Uint8Array;
        try {
            bytes = await getPluginState(instanceId);
        } catch {
            if (
                !isStillOwned() ||
                externalPluginActivationTasks.has(instanceId) ||
                !externalPluginStateCaptureAuthority.isCurrent(instanceId, token) ||
                !isChunkCurrent()
            ) {
                return 'superseded';
            }
            writeRemoteNotice(UNREADABLE_MESSAGE, 'not-applied');
            return 'not-applied';
        }

        if (
            !isStillOwned() ||
            externalPluginActivationTasks.has(instanceId) ||
            !externalPluginStateCaptureAuthority.isCurrent(instanceId, token) ||
            !isChunkCurrent()
        ) {
            return 'superseded';
        }

        const liveChunk = bytes.length > 0 ? bytesToBase64(bytes) : '';
        if (liveChunk === stateChunk) {
            recordAcceptedExternalPluginState(instanceId, stateChunk, token);
            return 'already-current';
        }

        const accepted = acceptedExternalPluginStates.get(instanceId);
        const acceptedChunk = accepted?.authorityToken === token ? accepted.stateChunk : undefined;
        const untouched =
            acceptedChunk !== undefined ? liveChunk === acceptedChunk : !locallyEditedExternalInstances.has(instanceId);

        if (untouched) {
            return applyIncomingChunk();
        }

        writeRemoteNotice(CONFLICT_MESSAGE, 'conflict');
        return 'conflict';
    });
}
