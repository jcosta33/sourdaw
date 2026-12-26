/**
 * The text a project stores to name a plugin wherever it is installed:
 * `<format>:<descriptor_id>`. A descriptor id may contain colons, so only the
 * first one separates.
 */
export function parsePortablePluginId(text: string | undefined): { format: string; descriptorId: string } | undefined {
    const separator = text?.indexOf(':') ?? -1;
    if (text === undefined || separator <= 0 || separator === text.length - 1) {
        return undefined;
    }
    return { format: text.slice(0, separator), descriptorId: text.slice(separator + 1) };
}
