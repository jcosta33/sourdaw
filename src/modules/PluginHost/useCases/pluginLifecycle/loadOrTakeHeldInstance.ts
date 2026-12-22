import { logger } from '#/infra/logger/appLogger';
import { parsePortablePluginId } from '#/utils/parsePortablePluginId';

import { type PluginInstance } from '../../repositories/pluginBridge/types';

import { loadPlugin } from './loadPlugin';
import { pendingKeyedUnloads } from './pendingKeyedUnloads';
import { type DevicePluginLoad } from './resolveDevicePluginLoad';

type HeldOrFreshLoad = {
    device: { pluginId: string; portableId?: string; instanceId: string };
    load: DevicePluginLoad;
    heldInstance: PluginInstance | null;
    identity: Parameters<typeof loadPlugin>[2];
    isCurrentActivation: () => boolean;
    /** Told the id a second attempt is about to ask for. */
    onSecondLoadId: (loadPluginId: string) => void;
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

/** The instance an overtaken load left, else a fresh load. */
export async function loadOrTakeHeldInstance(request: HeldOrFreshLoad): Promise<PluginInstance> {
    const { device, load, heldInstance, identity, onSecondLoadId } = request;
    if (heldInstance !== null) {
        return heldInstance;
    }
    function retryBySecondId(error: unknown): string | undefined {
        const secondLoadId = readSecondLoadId(request);
        if (secondLoadId !== undefined) {
            logger.warn(`External plugin ${device.pluginId} did not load by its saved id: ${String(error)}`);
            onSecondLoadId(secondLoadId);
        }
        return secondLoadId;
    }
    return loadPlugin(load.loadPluginId, device.instanceId, identity, retryBySecondId);
}
