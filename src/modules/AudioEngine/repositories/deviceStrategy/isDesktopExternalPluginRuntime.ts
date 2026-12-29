/**
 * Whether this process is the desktop runtime, for the offline plugin
 * refusal's own gate.
 *
 * Only module-root repositories may call the desktop bridge, so this thin
 * wrapper is the legal seam for the use cases that need the probe.
 */

import { isDesktopRuntime } from '#/utils/desktopBridge';

export function isDesktopExternalPluginRuntime(): boolean {
    return isDesktopRuntime();
}
