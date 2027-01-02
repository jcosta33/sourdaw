import { logger } from '#/infra/logger/appLogger';
import { desktopSafeStart, isDesktopRuntime } from '#/utils/desktopBridge';

const MAX_SAFE_START_STRING_LENGTH = 512;

type SafeStartPluginLoadEntry = {
    readonly instanceId: string;
    readonly pluginId: string;
    readonly pluginName: string;
};

function normalizeBoundedString(value: string, fallback: string): string {
    const trimmed = value.trim();
    const candidate = trimmed.length > 0 ? trimmed : fallback;
    return candidate.slice(0, MAX_SAFE_START_STRING_LENGTH);
}

/**
 * Record an in-flight native plugin load on disk before `loadPlugin` executes so
 * an ungraceful process termination identifies the plug-in on the next launch.
 * Returns `undefined` synchronously off-desktop so callers avoid an extra microtask.
 */
export function beginSafeStartPluginLoad(entry: SafeStartPluginLoadEntry): Promise<void> | undefined {
    if (!isDesktopRuntime()) {
        return undefined;
    }
    const instanceId = entry.instanceId.trim().slice(0, MAX_SAFE_START_STRING_LENGTH);
    const pluginId = entry.pluginId.trim().slice(0, MAX_SAFE_START_STRING_LENGTH);
    if (instanceId.length === 0 || pluginId.length === 0) {
        return undefined;
    }
    try {
        return desktopSafeStart()
            .beginPluginLoad({
                instanceId,
                pluginId,
                pluginName: normalizeBoundedString(entry.pluginName, pluginId),
            })
            .catch((error: unknown) => {
                logger.warn(`Failed to write safe-start plugin load marker for ${instanceId}:`, error);
            });
    } catch (error) {
        logger.warn(`Failed to write safe-start plugin load marker for ${instanceId}:`, error);
        return undefined;
    }
}
