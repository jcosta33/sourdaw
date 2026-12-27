import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { onPluginServiceChanged } from '../../repositories/pluginBridge/onPluginServiceChanged';
import {
    defaultExternalPluginActivationState,
    externalPluginActivationStore,
    type ExternalPluginActivationStatus,
} from '../../stores/externalPluginActivationStore';

import { externalPluginRemoteStateMessages } from './externalPluginRemoteStateMessages';
import { externalPluginServiceMessages } from './externalPluginServiceMessages';
import {
    loadedExternalInstancePluginIds,
    loadedExternalInstancePluginNames,
    loadedExternalInstances,
} from './loadedExternalInstances';
import { pluginOutOfServiceMessage } from './pluginOutOfServiceMessage';

/**
 * The single live subscription, or `null` when none is running. Held as the
 * in-flight promise so concurrent activations cannot start a second listener
 * while the first is still resolving.
 */
let subscription: Promise<() => void> | null = null;

function setSlot(instanceId: string, entry: ExternalPluginActivationStatus): void {
    externalPluginActivationStore.update((state) => {
        const current = state ?? defaultExternalPluginActivationState;
        return { ...current, byInstanceId: { ...current.byInstanceId, [instanceId]: entry } };
    });
}

/**
 * Whether the slot is free for this watcher to write: healthy, or still holding
 * the message it wrote itself. A failed restore or another degraded note
 * (no engine yet) belongs to its own writer and is left standing.
 */
function slotIsOurs(instanceId: string, remembered: string | undefined): boolean {
    const entry = externalPluginActivationStore.value?.byInstanceId[instanceId];
    if (entry?.status !== 'active') {
        return false;
    }
    return (
        entry.message === undefined ||
        entry.message === remembered ||
        entry.message === externalPluginRemoteStateMessages.get(instanceId)?.message
    );
}

function takeOutOfService(instanceId: string, reason: string): void {
    const pluginId = loadedExternalInstancePluginIds.get(instanceId) ?? instanceId;
    const message = pluginOutOfServiceMessage(reason);
    // 'active' with a message is the slot's degraded rendering: the editor stays
    // openable, so the musician can undo whatever caused it. 'error' would hide it.
    const remembered = externalPluginServiceMessages.get(instanceId);
    externalPluginServiceMessages.set(instanceId, message);
    if (slotIsOurs(instanceId, remembered)) {
        setSlot(instanceId, { status: 'active', message });
    }
    logger.warn(`External plugin ${pluginId} instance ${instanceId}: ${message}`);
    notifyUser(`${loadedExternalInstancePluginNames.get(instanceId) ?? 'A plugin'}: ${message}`, 'warning');
}

function putBackInService(instanceId: string): void {
    const message = externalPluginServiceMessages.get(instanceId);
    externalPluginServiceMessages.delete(instanceId);
    if (message === undefined) {
        return;
    }
    const entry = externalPluginActivationStore.value?.byInstanceId[instanceId];
    if (entry?.status !== 'active' || entry.message !== message) {
        return;
    }
    const remoteMessage = externalPluginRemoteStateMessages.get(instanceId)?.message;
    setSlot(instanceId, remoteMessage ? { status: 'active', message: remoteMessage } : { status: 'active' });
}

/**
 * Ensure the `plugin-service-changed` subscription is live, showing an instance
 * the host took out of service on its device slot and clearing it when the host
 * puts the instance back.
 *
 * Idempotent: the first activation starts it and every later one reuses it. If
 * subscribing fails the slot is released so a later activation retries rather
 * than leaving service changes permanently unheard.
 */
export function watchExternalPluginService(): void {
    if (subscription) {
        return;
    }

    subscription = onPluginServiceChanged(({ instance_id: instanceId, out_of_service_reason: reason }) => {
        if (!loadedExternalInstances.has(instanceId)) {
            return;
        }
        if (reason === null) {
            putBackInService(instanceId);
            return;
        }
        takeOutOfService(instanceId, reason);
    }).catch((error: unknown) => {
        subscription = null;
        logger.warn(`Failed to subscribe to native plugin service changes: ${String(error)}`);
        return () => {};
    });
}
