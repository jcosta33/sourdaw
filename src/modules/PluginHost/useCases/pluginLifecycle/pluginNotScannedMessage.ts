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
    // With no portable id the plugin may be scanned at another place, so only the old place is known to lack it.
    const sentence =
        format === undefined
            ? `${name} was not found where this project last used it. Its settings are kept in the project. ` +
              'Put it back there and scan plugin folders.'
            : `${name} (${format.toUpperCase()}) is not among the scanned plugins. Its settings are kept in the project. ` +
              'Install it and scan plugin folders.';
    return isUnrecordedPluginFailure(nativeReason) ? sentence : `${sentence} ${nativeReason}`;
}
