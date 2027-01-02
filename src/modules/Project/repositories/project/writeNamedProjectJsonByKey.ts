import {
    getRecentProjectBranchesKey,
    MAX_RECENT_PROJECT_BRANCHES_BYTES,
    RECENT_PROJECT_BRANCHES_FORMAT_VERSION,
    type StoredRecentProjectBranchesV1,
} from '../../models/RecentProjectBranches';

import { storageSupport } from './storageSupport';

/**
 * Write a named project blob under a full storage key. The caller passes the
 * complete key — e.g. `sourdaw:project:<createdAt>` — so the write key matches
 * the recent-projects entry key and {@link readNamedProjectJson}'s read key
 * exactly.
 *
 * IndexedDB is the only store project content is written to: localStorage holds
 * the recent-projects index and pointers, never a document. Resolves only once
 * the transaction has committed, and rejects when it aborts or when the
 * database cannot be opened — callers must not report a save as successful
 * without observing this promise settle.
 */
export async function writeNamedProjectJsonByKey(
    key: string,
    json: string,
    branchBundle?: StoredRecentProjectBranchesV1 | null
): Promise<void> {
    if (branchBundle === undefined) {
        await storageSupport.putIndexedDb(key, json);
        return;
    }
    if (branchBundle === null) {
        await storageSupport.putIndexedDbBatch([{ key, value: json }], [getRecentProjectBranchesKey(key)]);
        return;
    }
    if (
        branchBundle.formatVersion !== RECENT_PROJECT_BRANCHES_FORMAT_VERSION ||
        !(branchBundle.sdaw instanceof Uint8Array) ||
        branchBundle.sdaw.byteLength === 0 ||
        branchBundle.sdaw.byteLength > MAX_RECENT_PROJECT_BRANCHES_BYTES
    ) {
        throw new Error('[writeNamedProjectJsonByKey] Invalid or oversized multi-branch project snapshot');
    }
    await storageSupport.putIndexedDbBatch([
        { key, value: json },
        { key: getRecentProjectBranchesKey(key), value: branchBundle },
    ]);
}
