import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { projectDirectoryBinding } from '../../../repositories/project/projectDirectoryBinding';

/**
 * Stop start-up from reopening the replaced project's folder over `projectId`. The project is
 * already open when this runs, so a failure warns instead of throwing.
 */
export async function forgetPreviousProjectFolder(projectId: string | undefined, failureNotice: string): Promise<void> {
    try {
        await projectDirectoryBinding.clearLastProjectDirectoryBinding(projectId);
    } catch (error) {
        logger.warn('Previous project folder binding could not be cleared:', error);
        notifyUser(failureNotice, 'warning');
    }
}
