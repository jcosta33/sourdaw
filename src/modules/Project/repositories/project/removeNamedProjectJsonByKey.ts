import { getRecentProjectBranchesKey } from '../../models/RecentProjectBranches';

import { storageSupport } from './storageSupport';

/** Delete a named project record and any companion branch bundle. Resolves once the transaction has committed and rejects when it aborts. */
export async function removeNamedProjectJsonByKey(key: string): Promise<void> {
    await storageSupport.putIndexedDbBatch([], [key, getRecentProjectBranchesKey(key)]);
}
