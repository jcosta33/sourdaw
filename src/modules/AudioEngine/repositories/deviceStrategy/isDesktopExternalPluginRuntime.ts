/**
 * Whether this process is the desktop runtime, for the offline plugin
 * refusal's own gate.
 *
 * Only module-root repositories may call the desktop bridge, so this thin
 * wrapper is the legal seam for a device factory that needs the probe.
 */

import { isDesktopRuntime } from '#/utils/desktopBridge';

export function isDesktopExternalPluginRuntime(): boolean {
    return isDesktopRuntime();
}
