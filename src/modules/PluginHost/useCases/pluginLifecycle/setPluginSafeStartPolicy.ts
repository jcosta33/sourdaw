import { pluginSafeStartStore, type PluginSafeStartPolicy } from '../../stores/pluginSafeStartStore';

let nextOwnerToken = 0;

/** Set the active safe-start policy, arm it for the incoming project switch, and return its owner token. */
export function setPluginSafeStartPolicy(policy: PluginSafeStartPolicy): number {
    nextOwnerToken += 1;
    pluginSafeStartStore.set({
        policy,
        allowedInstanceIds: [],
        armedForNextSwitch: true,
        ownerToken: nextOwnerToken,
    });
    return nextOwnerToken;
}
