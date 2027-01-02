import { logger } from '#/infra/logger/appLogger';
import { desktopSafeStart, isDesktopRuntime } from '#/utils/desktopBridge';

const MAX_SAFE_START_STRING_LENGTH = 512;

/** Clear the in-flight native plugin load marker once load and state restore settle. */
export function endSafeStartPluginLoad(instanceId: string): Promise<void> | undefined {
    if (!isDesktopRuntime()) {
        return undefined;
    }
    const normalizedId = instanceId.trim().slice(0, MAX_SAFE_START_STRING_LENGTH);
    if (normalizedId.length === 0) {
        return undefined;
    }
    try {
        return desktopSafeStart()
            .endPluginLoad(normalizedId)
            .catch((error: unknown) => {
                logger.warn(`Failed to clear safe-start plugin load marker for ${normalizedId}:`, error);
            });
    } catch (error) {
        logger.warn(`Failed to clear safe-start plugin load marker for ${normalizedId}:`, error);
        return undefined;
    }
}
