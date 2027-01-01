import { defaultPluginScanState, pluginScanStore } from '../../stores/pluginScanStore';
import { buildPortablePluginId } from '../pluginScan/buildPortablePluginId';
import { findScannedPluginForDevice } from '../pluginScan/findScannedPluginForDevice';
import { isRowAtSavedId } from '../pluginScan/isRowAtSavedId';

/** The id to ask the native host for, and the portable id of the scanned row that supplied it. */
export type DevicePluginLoad = Readonly<{
    loadPluginId: string;
    portableId?: string;
    isScanned: boolean;
    /** Only the device's portable id named what is loaded; the saved id did not. */
    foundElsewhere: boolean;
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
        return { loadPluginId: pluginId, isScanned: false, foundElsewhere: false };
    }
    const foundElsewhere = !isRowAtSavedId(row, pluginId);
    return { loadPluginId: row.id, portableId: buildPortablePluginId(row), isScanned: true, foundElsewhere };
}
