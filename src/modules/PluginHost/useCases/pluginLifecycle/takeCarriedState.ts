import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { defaultPluginScanState, pluginScanStore } from '../../stores/pluginScanStore';
import { buildPortablePluginId } from '../pluginScan/buildPortablePluginId';

import {
    carriedExternalPluginStateFence,
    carriedExternalPluginStates,
    type CarriedExternalPluginState,
} from './carriedExternalPluginStates';

type ActivatingDevice = { pluginId: string; portableId?: string; pluginName?: string };

/**
 * The live state a teardown carried for this instance, when it was read under
 * the same project id. A plugin loaded at the saved id takes it and decides
 * whether to accept it. One found elsewhere is the plugin the device's portable
 * id names, so it takes only a carry naming the same one: other bytes could
 * replace its saved state.
 * Every activation advances the slot here, carry or not, so a teardown read
 * from before this activation cannot plant a carry on the instance it brings
 * back.
 */
export function takeCarriedState(
    instanceId: string,
    { pluginId, portableId, pluginName }: ActivatingDevice,
    foundElsewhere: boolean
): CarriedExternalPluginState | undefined {
    carriedExternalPluginStateFence.advanceSlot(instanceId);
    const carried = carriedExternalPluginStates.get(instanceId);
    if (carried === undefined) {
        return undefined;
    }
    if (carried.pluginId !== pluginId) {
        carriedExternalPluginStates.delete(instanceId);
        return undefined;
    }
    if (foundElsewhere && (carried.portableId === undefined || carried.portableId !== portableId)) {
        carriedExternalPluginStates.delete(instanceId);
        reportEditsLeftBehind(instanceId, carried, pluginName ?? 'this plugin');
        return undefined;
    }
    return carried;
}

/** Names the plugin whose edits are lost, as far as the scan list still knows it, not the one now loaded. */
function reportEditsLeftBehind(instanceId: string, carried: CarriedExternalPluginState, deviceName: string): void {
    const scanned = (pluginScanStore.value ?? defaultPluginScanState).scannedPlugins;
    const producer = scanned.find((plugin) => buildPortablePluginId(plugin) === carried.portableId);
    const lostName = producer?.name ?? 'another plugin';
    logger.warn(
        `External plugin ${carried.pluginId} instance ${instanceId} dropped carried live state from another plugin.`
    );
    notifyUser(
        `Unsaved edits in ${lostName} could not be restored, because ${deviceName} is loaded in its place.`,
        'warning'
    );
}
