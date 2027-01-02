import { logger } from '#/infra/logger/appLogger';
import { parsePortablePluginId } from '#/utils/parsePortablePluginId';

import { type HeldPluginLoad } from './externalPluginActivationTasks';
import { loadPlugin } from './loadPlugin';
import { pendingKeyedUnloads } from './pendingKeyedUnloads';
import { type DevicePluginLoad } from './resolveDevicePluginLoad';

type HeldOrFreshLoad = {
    device: { pluginId: string; portableId?: string; instanceId: string };
    load: DevicePluginLoad;
    heldLoad: HeldPluginLoad | null;
    identity: Parameters<typeof loadPlugin>[2];
    isCurrentActivation: () => boolean;
    beforeLoad?: () => Promise<void> | void;
};

/**
 * With no scanned row, the saved id is a path hash that stops resolving when the
 * plugin moves, so a refused load is asked for once more by descriptor id. A
 * removal or rebuild admitted meanwhile owns the instance, and a second load
 * would leave a plugin nothing holds.
 */
function readSecondLoadId({ device, load, isCurrentActivation }: HeldOrFreshLoad): string | undefined {
    const descriptorId = parsePortablePluginId(device.portableId)?.descriptorId;
    if (load.isScanned || descriptorId === device.pluginId) {
        return undefined;
    }
    if (pendingKeyedUnloads.has(device.instanceId) || !isCurrentActivation()) {
        return undefined;
    }
    return descriptorId;
}

/** The load an overtaken activation left, else a fresh one, with the id it asked for. */
export async function loadOrTakeHeldInstance(request: HeldOrFreshLoad): Promise<HeldPluginLoad> {
    const { device, load, heldLoad, identity, beforeLoad } = request;
    if (heldLoad !== null) {
        return heldLoad;
    }
    let { loadPluginId, foundElsewhere, portableId } = load;
    function retryBySecondId(error: unknown): string | undefined {
        const secondLoadId = readSecondLoadId(request);
        if (secondLoadId !== undefined) {
            logger.warn(`External plugin ${device.pluginId} did not load by its saved id: ${String(error)}`);
            loadPluginId = secondLoadId;
            foundElsewhere = true;
            // No row was loaded; the id asked for is the device's, so that is the plugin now held.
            portableId = device.portableId;
        }
        return secondLoadId;
    }
    const instance = await loadPlugin(loadPluginId, device.instanceId, identity, {
        readRetryId: retryBySecondId,
        beforeLoad,
    });
    return { instance, loadPluginId, portableId, foundElsewhere };
}
