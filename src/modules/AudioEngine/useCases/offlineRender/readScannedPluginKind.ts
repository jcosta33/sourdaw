import { pluginScanStore } from '#/modules/PluginHost/stores';
import { findScannedPluginForDevice } from '#/modules/PluginHost/useCases';

import { type Device } from '../../models/TrackViewTypes';

import { type HostedPluginKind } from './nativeOfflineHostedDevice';

/** The scan's own split, mirrored from `chain_kind_for_category`. */
export function readScannedPluginKind(
    device: Pick<Device, 'externalPluginId' | 'externalPluginPortableId'>
): HostedPluginKind | null {
    const plugin = findScannedPluginForDevice(device, pluginScanStore.value?.scannedPlugins ?? []);
    if (!plugin) {
        return null;
    }
    return plugin.category === 'instrument' ? 'instrument' : 'effect';
}
