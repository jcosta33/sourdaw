import { parsePortablePluginId } from '#/utils/parsePortablePluginId';

/** What a slot says when no scanned plugin matched and the native host refused the load. */
export function pluginNotScannedMessage(
    { pluginId, portableId, pluginName }: { pluginId: string; portableId?: string; pluginName?: string },
    nativeReason: string
): string {
    const format = parsePortablePluginId(portableId)?.format;
    const name = pluginName ?? pluginId;
    const plugin = format === undefined ? name : `${name} (${format.toUpperCase()})`;
    return (
        `${plugin} is not among the scanned plugins. Its settings are kept in the project. ` +
        `Install it and scan plugin folders. ${nativeReason}`
    );
}
