import { getFaustModuleLatencyMs, isFaustModule } from '#/modules/PluginHost/useCases';

import { deviceLatencyMap } from './helpers';

export const EXTERNAL_PLUGIN_DEVICE_TYPE = 'external-plugin';

/**
 * The latency a device type has by construction, in milliseconds. It never
 * reads `externalLatencyRegistry`: a live report exists only once the device's
 * node has loaded and is cleared when it is destroyed, so a caller that needs
 * the same answer every time (an offline render) reads this instead.
 *
 * A hosted plugin costs nothing here (see `getDeviceLatencyMs`), a Faust module
 * costs its compiled module's figure, and every other built-in its
 * `deviceLatencyMap` entry.
 */
export function getFixedDeviceLatencyMs(deviceType: string): number {
    if (deviceType === EXTERNAL_PLUGIN_DEVICE_TYPE) {
        return 0;
    }

    if (isFaustModule(deviceType)) {
        return getFaustModuleLatencyMs(deviceType);
    }

    return deviceLatencyMap[deviceType] ?? 0;
}
