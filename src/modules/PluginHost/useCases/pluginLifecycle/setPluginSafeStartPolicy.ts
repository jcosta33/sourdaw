import { pluginSafeStartStore, type PluginSafeStartPolicy } from '../../stores/pluginSafeStartStore';

/** Set the active safe-start policy and reset per-instance overrides for the next load. */
export function setPluginSafeStartPolicy(policy: PluginSafeStartPolicy): void {
    pluginSafeStartStore.set({
        policy,
        allowedInstanceIds: [],
    });
}
