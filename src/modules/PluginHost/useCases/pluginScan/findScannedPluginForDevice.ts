import { buildPortablePluginId } from './buildPortablePluginId';
import { isSupportedPluginFormat } from './supportedPluginFormats';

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
    const savedId = device.externalPluginId;
    const atSavedId =
        savedId === undefined
            ? []
            : [
                  ...supported.filter((plugin) => plugin.id === savedId),
                  ...supported.filter((plugin) => plugin.id !== savedId && plugin.descriptor_id === savedId),
              ];
    const portableId = device.externalPluginPortableId;
    const carryingPortableId =
        portableId === undefined ? [] : supported.filter((plugin) => buildPortablePluginId(plugin) === portableId);
    const both = atSavedId.find((plugin) => carryingPortableId.includes(plugin));
    return both ?? carryingPortableId[0] ?? atSavedId[0];
}
