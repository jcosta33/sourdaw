import { buildPortablePluginId } from './buildPortablePluginId';
import { isSupportedPluginFormat } from './supportedPluginFormats';

/** Whether the saved id names this row, by its row id or its descriptor id. */
export function isRowAtSavedId(plugin: { id: string; descriptor_id?: string }, savedId: string): boolean {
    return plugin.id === savedId || plugin.descriptor_id === savedId;
}

/** The rows the saved id names: by row id first, then by descriptor id. */
function rowsAtSavedId<TPlugin extends { id: string; descriptor_id?: string }>(
    plugins: readonly TPlugin[],
    savedId: string | undefined
): TPlugin[] {
    if (savedId === undefined) {
        return [];
    }
    return [
        ...plugins.filter((plugin) => plugin.id === savedId),
        ...plugins.filter((plugin) => plugin.id !== savedId && isRowAtSavedId(plugin, savedId)),
    ];
}

/**
 * The scanned row a device's plugin is, preferring in turn: the row at the saved
 * id that also carries the portable id, any row carrying the portable id, and the
 * row at the saved id whatever it now reports.
 */
export function findScannedPluginForDevice<TPlugin extends { id: string; format: string; descriptor_id?: string }>(
    device: { externalPluginId?: string; externalPluginPortableId?: string },
    scannedPlugins: readonly TPlugin[]
): TPlugin | undefined {
    const supported = scannedPlugins.filter((plugin) => isSupportedPluginFormat(plugin.format));
    const atSavedId = rowsAtSavedId(supported, device.externalPluginId);
    const portableId = device.externalPluginPortableId;
    const carryingPortableId =
        portableId === undefined ? [] : supported.filter((plugin) => buildPortablePluginId(plugin) === portableId);
    const both = atSavedId.find((plugin) => carryingPortableId.includes(plugin));
    return both ?? carryingPortableId[0] ?? atSavedId[0];
}
