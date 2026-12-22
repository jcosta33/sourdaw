import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { defaultPluginScanState, pluginScanStore } from '../../stores/pluginScanStore';
import { buildPortablePluginId } from '../pluginScan/buildPortablePluginId';

import {
    carriedExternalPluginStateFence,
    carriedExternalPluginStates,
    type CarriedExternalPluginState,
} from './carriedExternalPluginStates';
import { type HeldPluginLoad } from './externalPluginActivationTasks';

type ActivatingDevice = { pluginId: string; pluginName?: string };

/**
 * The live state a teardown carried for this instance, when it was read under
 * the same project id. A plugin loaded at the saved id takes it and decides
 * whether to accept it. One found elsewhere takes only a carry naming its own
 * portable id: other bytes could replace its saved state. That id is the loaded
 * plugin's, which a load an overtaken activation left keeps even when the
 * device's has changed since.
 * Every activation advances the slot here, carry or not, so a teardown read
 * from before this activation cannot plant a carry on the instance it brings
 * back.
 */
export function takeCarriedState(
    instanceId: string,
    { pluginId, pluginName }: ActivatingDevice,
    { portableId, foundElsewhere }: Pick<HeldPluginLoad, 'portableId' | 'foundElsewhere'>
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
    // A row with no descriptor id has no portable id either, so a carry without one must match none.
    const producer =
        carried.portableId === undefined
            ? undefined
            : scanned.find((plugin) => buildPortablePluginId(plugin) === carried.portableId);
    const lostName = producer?.name ?? 'another plugin';
    logger.warn(
        `External plugin ${carried.pluginId} instance ${instanceId} dropped carried live state from another plugin.`
    );
    notifyUser(
        `Unsaved edits in ${lostName} could not be restored, because ${deviceName} is loaded in its place.`,
        'warning'
    );
}
