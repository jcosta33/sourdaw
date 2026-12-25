import {
    defaultExternalPluginActivationState,
    externalPluginActivationStore,
    type ExternalPluginActivationStatus,
} from '../../stores/externalPluginActivationStore';

import { externalPluginRemoteStateMessages } from './externalPluginRemoteStateMessages';
import { externalPluginServiceMessages } from './externalPluginServiceMessages';

/**
 * Clear the collaborator-update notice remembered for one instance, restoring
 * the slot to plain `active` (or its active out-of-service message) only when
 * the slot still shows that exact notice.
 */
export function clearExternalPluginRemoteStateNotice(instanceId: string): void {
    const remembered = externalPluginRemoteStateMessages.get(instanceId);
    externalPluginRemoteStateMessages.delete(instanceId);
    if (remembered === undefined) {
        return;
    }

    externalPluginActivationStore.update((state) => {
        const current = state ?? defaultExternalPluginActivationState;
        const entry = current.byInstanceId[instanceId];
        if (entry?.status !== 'active' || entry.message !== remembered.message) {
            return current;
        }
        const serviceMessage = externalPluginServiceMessages.get(instanceId);
        const slot: ExternalPluginActivationStatus = serviceMessage
            ? { status: 'active', message: serviceMessage }
            : { status: 'active' };
        return {
            ...current,
            byInstanceId: { ...current.byInstanceId, [instanceId]: slot },
        };
    });
}
