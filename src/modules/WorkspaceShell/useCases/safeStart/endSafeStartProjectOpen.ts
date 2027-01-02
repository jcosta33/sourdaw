import { logger } from '#/infra/logger/appLogger';

import { safeStartDesktop } from '../../repositories/safeStartDesktop';

/** Clear the on-disk project-open marker once the project open sequence settles. */
export async function endSafeStartProjectOpen(): Promise<void> {
    const desktop = safeStartDesktop();
    if (!desktop) {
        return;
    }
    try {
        await desktop.endProjectOpen();
    } catch (error) {
        logger.warn('Failed to clear safe-start project-open marker:', error);
    }
}
