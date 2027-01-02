import {
    defaultExternalPluginActivationState,
    externalPluginActivationStore,
} from '../../stores/externalPluginActivationStore';
import { defaultPluginSafeStartState, pluginSafeStartStore } from '../../stores/pluginSafeStartStore';

/** Allow a single safe-start switched-off plugin instance to activate on demand. */
export function enableSafeStartExternalPlugin(instanceId: string): void {
    pluginSafeStartStore.update((state) => {
        const current = state ?? defaultPluginSafeStartState;
        if (current.allowedInstanceIds.includes(instanceId)) {
            return current;
        }
        return {
            ...current,
            allowedInstanceIds: [...current.allowedInstanceIds, instanceId],
        };
    });
    externalPluginActivationStore.update((state) => {
        const current = state ?? defaultExternalPluginActivationState;
        if (current.byInstanceId[instanceId]?.status !== 'disabled') {
            return current;
        }
        const { [instanceId]: _disabled, ...byInstanceId } = current.byInstanceId;
        return { ...current, byInstanceId };
    });
}
