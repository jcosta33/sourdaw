import { pluginSafeStartStore, type PluginSafeStartPolicy } from '../../stores/pluginSafeStartStore';

/** Set the active safe-start policy and arm it for the incoming project switch. */
export function setPluginSafeStartPolicy(policy: PluginSafeStartPolicy): void {
    pluginSafeStartStore.set({
        policy,
        allowedInstanceIds: [],
        armedForNextSwitch: true,
    });
}
