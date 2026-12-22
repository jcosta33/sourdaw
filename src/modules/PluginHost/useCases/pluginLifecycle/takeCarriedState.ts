import {
    carriedExternalPluginStateFence,
    carriedExternalPluginStates,
    type CarriedExternalPluginState,
} from './carriedExternalPluginStates';
import { loadedExternalInstancePortableIds } from './loadedExternalInstances';

/**
 * The live state a teardown carried for this instance, when it came from the
 * same plugin: the same project id, and no other portable id where both the
 * producer's and the loaded row's are known. Every activation advances the slot here, carry or not, so a
 * teardown read from before this activation cannot plant a carry on the
 * instance it brings back.
 */
export function takeCarriedState(instanceId: string, pluginId: string): CarriedExternalPluginState | undefined {
    carriedExternalPluginStateFence.advanceSlot(instanceId);
    const carried = carriedExternalPluginStates.get(instanceId);
    if (carried === undefined) {
        return undefined;
    }
    const loadedPortableId = loadedExternalInstancePortableIds.get(instanceId);
    const isAnotherPlugin =
        carried.portableId !== undefined && loadedPortableId !== undefined && carried.portableId !== loadedPortableId;
    if (carried.pluginId !== pluginId || isAnotherPlugin) {
        carriedExternalPluginStates.delete(instanceId);
        return undefined;
    }
    return carried;
}
