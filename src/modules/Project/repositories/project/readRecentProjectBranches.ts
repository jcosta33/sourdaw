import {
    getRecentProjectBranchesKey,
    parseRecentProjectBranches,
    type ParseRecentProjectBranchesResult,
} from '../../models/RecentProjectBranches';

import { storageSupport } from './storageSupport';

/**
 * Read and validate the companion multi-branch bundle for a named project entry.
 * Rejects when IndexedDB cannot be read so callers never fall back to opening
 * only the active branch when branch storage failed.
 */
export async function readRecentProjectBranches(key: string): Promise<ParseRecentProjectBranchesResult> {
    await storageSupport.initializeIndexedDb();
    const raw = await storageSupport.readIndexedDbValueOrThrow(getRecentProjectBranchesKey(key));
    return parseRecentProjectBranches(raw);
}
