/**
 * Whether this process is the desktop runtime, for the offline plugin
 * refusal's own gate.
 *
 * `buildDeviceChain` cannot call the desktop bridge directly — only module-root
 * repositories may — so this thin wrapper is the legal seam for the use cases
 * that need the probe, mirroring `isNativeGraphRuntime` and every other
 * module's own desktop-runtime probe.
 */

import { isDesktopRuntime } from '#/utils/desktopBridge';

export function isDesktopExternalPluginRuntime(): boolean {
    return isDesktopRuntime();
}
