import { logger } from '#/infra/logger/appLogger';

import { safeStartDesktop } from '../../repositories/safeStartDesktop';
import { safeStartPromptStore } from '../../stores/safeStartStore';

/** Clear the visible safe-start prompt and dismiss any persisted crash/launch state in desktop main. */
export async function dismissSafeStartLaunchState(): Promise<void> {
    safeStartPromptStore.set(null);
    const desktop = safeStartDesktop();
    if (!desktop) {
        return;
    }
    try {
        await desktop.dismiss();
    } catch (error) {
        logger.warn('Failed to dismiss safe-start launch state:', error);
    }
}
