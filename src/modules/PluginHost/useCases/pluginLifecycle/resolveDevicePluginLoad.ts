import { defaultPluginScanState, pluginScanStore } from '../../stores/pluginScanStore';
import { buildPortablePluginId } from '../pluginScan/buildPortablePluginId';
import { findScannedPluginForDevice } from '../pluginScan/findScannedPluginForDevice';

/** The id to ask the native host for, and the portable id of the scanned row that supplied it. */
export type DevicePluginLoad = Readonly<{
    loadPluginId: string;
    portableId?: string;
    isScanned: boolean;
}>;

export function resolveDevicePluginLoad({
    pluginId,
    portableId,
}: {
    pluginId: string;
    portableId?: string;
}): DevicePluginLoad {
    const row = findScannedPluginForDevice(
        { externalPluginId: pluginId, externalPluginPortableId: portableId },
        (pluginScanStore.value ?? defaultPluginScanState).scannedPlugins
    );
    if (row === undefined) {
        return { loadPluginId: pluginId, isScanned: false };
    }
    return { loadPluginId: row.id, portableId: buildPortablePluginId(row), isScanned: true };
}
