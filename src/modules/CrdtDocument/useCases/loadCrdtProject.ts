import { resetActionReplayAuthority } from '#/modules/Command/useCases';
import { logger } from '#/infra/logger/appLogger';

import { type DocumentBundle } from '../models/CrdtDocumentTypes';
import { automergeRepository } from '../repositories/automergeRepository';
import { branchStateAuthority } from '../repositories/branchStateAuthority';
import { loadPersistenceSnapshotFromIdb } from '../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import { type CrdtPersistenceAuthority } from '../repositories/crdtPersistence/persistenceAuthorityModel';
import { saveAllToIdb, type SaveAllToIdbResult } from '../repositories/crdtPersistence/saveAllToIdb';
import { sanitizePersistedActionHistoryBundle } from '../repositories/sanitizePersistedActionHistoryBundle';

import { applyLoadedRootOwner, decideLoadedRootOwner } from './reconcileLoadedRootBranch';
import { runCrdtPersistenceLoad } from './runCrdtPersistenceLoad';
import { whenBranchStateSettled } from './whenBranchStateSettled';

const MAX_SANITIZATION_ATTEMPTS = 3;
const MAX_ROOT_OWNER_ATTEMPTS = MAX_SANITIZATION_ATTEMPTS;

type StoredProject = { bundle: DocumentBundle; authority: CrdtPersistenceAuthority };

/** `null` when the load lost the right to commit. */
async function sanitizeStoredProject(stored: StoredProject, canCommit: () => boolean): Promise<StoredProject | null> {
    let { bundle, authority } = stored;
    for (let attempt = 0; attempt < MAX_SANITIZATION_ATTEMPTS; attempt++) {
        const sanitized = sanitizePersistedActionHistoryBundle({ bundle });
        bundle = sanitized.bundle;
        if (!sanitized.changed) {
            break;
        }
        if (!canCommit()) {
            return null;
        }

        const persisted = await saveAllToIdb(bundle, { expectedAuthority: authority });
        if (persisted.status === 'committed') {
            authority = persisted.authority;
            break;
        }
        if (attempt === MAX_SANITIZATION_ATTEMPTS - 1) {
            throw new Error('[loadCrdtProject] Persisted project kept changing during action-history sanitation');
        }
        bundle = persisted.bundle;
        authority = persisted.authority;
    }
    return { bundle, authority };
}

/**
 * Store the root's owner as its lineage. `null` when storage rejected the write:
 * the project still opens, and the queue keeps the lineage pending.
 */
async function storeRootOwner(stored: StoredProject, ownerId: string): Promise<SaveAllToIdbResult | null> {
    try {
        return await saveAllToIdb(stored.bundle, {
            expectedAuthority: stored.authority,
            nextRootLineage: ownerId,
        });
    } catch (error) {
        logger.warn('[loadCrdtProject] Could not store the loaded root branch; the next save will:', error);
        return null;
    }
}

/**
 * Load a CRDT project from persistence (IndexedDB).
 * Returns true if a project was loaded, false if none was found.
 */
type LoadCrdtProjectInput = {
    shouldCommit?: () => boolean;
};

export function loadCrdtProject({ shouldCommit }: LoadCrdtProjectInput = {}): Promise<boolean> {
    return runCrdtPersistenceLoad(async ({ shouldCommit: shouldCommitQueue }) => {
        function canCommit(): boolean {
            return shouldCommitQueue() && shouldCommit?.() !== false;
        }
        const superseded = { loaded: false, snapshot: null };
        if (!canCommit()) {
            return superseded;
        }

        const snapshot = await loadPersistenceSnapshotFromIdb();
        if (!canCommit()) {
            return superseded;
        }
        if (!snapshot?.bundle) {
            return { loaded: false, snapshot };
        }

        let stored: StoredProject = { bundle: snapshot.bundle, authority: snapshot.authority };
        for (let attempt = 0; attempt < MAX_ROOT_OWNER_ATTEMPTS; attempt++) {
            const active = await sanitizeStoredProject(stored, canCommit);
            if (!active || !canCommit()) {
                return superseded;
            }

            const installed: { headsByDoc?: Map<string, string[]> } = {};
            const committed = await automergeRepository.loadAll({
                bundle: active.bundle,
                shouldCommit: canCommit,
                onInstalled: (headsByDoc) => {
                    installed.headsByDoc = headsByDoc;
                    resetActionReplayAuthority();
                },
            });
            if (!committed || !canCommit()) {
                return superseded;
            }
            // The active branch is only meaningful once the boot recovery has
            // decided who owns the branch list. Read before it, the loaded root can
            // be attributed to a branch an abandoned collaboration session projected.
            await whenBranchStateSettled();

            const ownerId = decideLoadedRootOwner(active.authority.rootLineage);
            let authority = active.authority;
            if (ownerId !== null && ownerId !== authority.rootLineage) {
                if (!canCommit()) {
                    return superseded;
                }
                const saved = await storeRootOwner(active, ownerId);
                if (!canCommit()) {
                    return superseded;
                }
                if (saved?.status === 'conflict') {
                    // Another writer got there first, so both records are re-read.
                    stored = { bundle: saved.bundle, authority: saved.authority };
                    branchStateAuthority.hydrateFromDurableState();
                    continue;
                }
                authority = saved?.authority ?? authority;
            }
            if (ownerId !== null) {
                applyLoadedRootOwner(ownerId);
            }
            return {
                loaded: true,
                durableHeadsByDoc: installed.headsByDoc,
                rootLineage: ownerId ?? undefined,
                snapshot: { ...snapshot, authority, bundle: active.bundle },
            };
        }
        throw new Error('[loadCrdtProject] Persisted project kept changing while its root branch was being stored');
    });
}
