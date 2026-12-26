import { logger } from '#/infra/logger/appLogger';

import { branchStateAuthority } from '../../repositories/branchStateAuthority';
import { branchStore } from '../../stores/branchStore';

/**
 * Store the list in memory, against the revision its root's owner was decided on,
 * so a later projection of the durable list keeps that owner. `false` when
 * nothing was stored: the refusal may have projected the durable list over memory.
 */
export async function storeLoadedRootList(decidedRevision: number): Promise<boolean> {
    const state = branchStore.value;
    if (!state || branchStateAuthority.isListOwnedElsewhere()) {
        return false;
    }

    const committed = await branchStateAuthority.commit({ expectedRevision: decidedRevision, next: state });
    if (committed.status === 'refused') {
        logger.warn(
            `[CrdtDocument] Could not store the list naming the loaded root branch (${committed.reason}); ` +
                'the next load will.'
        );
        return false;
    }
    return true;
}
