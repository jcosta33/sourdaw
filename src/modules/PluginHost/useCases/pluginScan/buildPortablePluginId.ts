/** `undefined` for a row without a usable descriptor id. The id is written exactly as scanned. */
export function buildPortablePluginId(plugin: { format: string; descriptor_id?: string }): string | undefined {
    if (!plugin.format || !plugin.descriptor_id) {
        return undefined;
    }
    return `${plugin.format}:${plugin.descriptor_id}`;
}
