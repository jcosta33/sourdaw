import { logger } from '#/infra/logger/appLogger';

import { removeNamedProjectJsonByKey } from '../../../repositories/project/removeNamedProjectJsonByKey';

import { type KeptOwnVersion } from './keepOwnSavedVersion';

/**
 * Remove a copy this join made and no longer needs. The record goes first, so a copy that
 * cannot be deleted keeps its Recent entry.
 */
export async function discardKeptVersion({
    copyKey,
    removeFromRecent,
}: Extract<KeptOwnVersion, { status: 'kept' }>): Promise<void> {
    try {
        await removeNamedProjectJsonByKey(copyKey);
        removeFromRecent();
    } catch (error) {
        logger.error(new Error('An unneeded copy of your saved version could not be removed', { cause: error }));
    }
}
