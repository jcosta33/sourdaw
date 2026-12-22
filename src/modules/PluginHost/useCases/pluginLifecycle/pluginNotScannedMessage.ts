import { parsePortablePluginId } from '#/utils/parsePortablePluginId';

import { isPluginUnresponsiveFailure } from './isPluginUnresponsiveFailure';
import { isUnrecordedPluginFailure } from './isUnrecordedPluginFailure';

/**
 * The reason for a load the native host refused when no scanned plugin matched.
 * An unresponsive refusal is answered as it stands, since the host did find the
 * plugin, and a refusal that only says it has no record of the id adds nothing.
 */
export function pluginNotScannedMessage(
    { portableId, pluginName }: { portableId?: string; pluginName?: string },
    nativeReason: string
): string {
    if (isPluginUnresponsiveFailure(nativeReason)) {
        return nativeReason;
    }
    const format = parsePortablePluginId(portableId)?.format;
    const name = pluginName ?? 'This plugin';
    const plugin = format === undefined ? name : `${name} (${format.toUpperCase()})`;
    const sentence =
        `${plugin} is not among the scanned plugins. Its settings are kept in the project. ` +
        'Install it and scan plugin folders.';
    return isUnrecordedPluginFailure(nativeReason) ? sentence : `${sentence} ${nativeReason}`;
}
