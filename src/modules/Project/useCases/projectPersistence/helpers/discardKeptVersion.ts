import { logger } from '#/infra/logger/appLogger';

import { removeNamedProjectJsonByKey } from '../../../repositories/project/removeNamedProjectJsonByKey';
import { removeFromRecentProjects } from '../../recentProjects/removeFromRecentProjects';

/**
 * Remove a copy this join made and no longer needs; `copyKey` must be the key it was written
 * under. The record goes first, so a copy that cannot be deleted keeps its Recent entry.
 */
export async function discardKeptVersion(copyKey: string): Promise<void> {
    try {
        await removeNamedProjectJsonByKey(copyKey);
        removeFromRecentProjects(copyKey);
    } catch (error) {
        logger.error(new Error('An unneeded copy of your saved version could not be removed', { cause: error }));
    }
}
