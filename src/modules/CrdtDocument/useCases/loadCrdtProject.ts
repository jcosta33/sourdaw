import { resetActionReplayAuthority } from '#/modules/Command/useCases';

import { automergeRepository } from '../repositories/automergeRepository';
import { loadPersistenceSnapshotFromIdb } from '../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import { saveAllToIdb } from '../repositories/crdtPersistence/saveAllToIdb';
import { sanitizePersistedActionHistoryBundle } from '../repositories/sanitizePersistedActionHistoryBundle';

import { reconcileLoadedRootBranch } from './reconcileLoadedRootBranch';
import { runCrdtPersistenceLoad } from './runCrdtPersistenceLoad';
import { whenBranchStateSettled } from './whenBranchStateSettled';

const MAX_SANITIZATION_ATTEMPTS = 3;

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
        if (!canCommit()) {
            return { loaded: false, snapshot: null };
        }

        const snapshot = await loadPersistenceSnapshotFromIdb();
        if (!canCommit()) {
            return { loaded: false, snapshot: null };
        }
        if (!snapshot?.bundle) {
            return { loaded: false, snapshot };
        }

        let active_bundle = snapshot.bundle;
        let active_authority = snapshot.authority;
        for (let attempt = 0; attempt < MAX_SANITIZATION_ATTEMPTS; attempt++) {
            const sanitized = sanitizePersistedActionHistoryBundle({ bundle: active_bundle });
            active_bundle = sanitized.bundle;
            if (!sanitized.changed) {
                break;
            }
            if (!canCommit()) {
                return { loaded: false, snapshot: null };
            }

            const persisted = await saveAllToIdb(active_bundle, { expectedAuthority: active_authority });
            if (persisted.status === 'committed') {
                active_authority = persisted.authority;
                break;
            }
            if (attempt === MAX_SANITIZATION_ATTEMPTS - 1) {
                throw new Error('[loadCrdtProject] Persisted project kept changing during action-history sanitation');
            }
            active_bundle = persisted.bundle;
            active_authority = persisted.authority;
        }
        if (!canCommit()) {
            return { loaded: false, snapshot: null };
        }

        const installed: { headsByDoc?: Map<string, string[]> } = {};
        const committed = await automergeRepository.loadAll({
            bundle: active_bundle,
            shouldCommit: canCommit,
            onInstalled: (headsByDoc) => {
                installed.headsByDoc = headsByDoc;
                resetActionReplayAuthority();
            },
        });
        if (!committed || !canCommit()) {
            return { loaded: false, snapshot: null };
        }
        // The active branch is only meaningful once the boot recovery has
        // decided who owns the branch list. Read before it, the loaded root can
        // be attributed to a branch an abandoned collaboration session projected.
        await whenBranchStateSettled();
        const rootLineage = reconcileLoadedRootBranch(active_authority);
        return {
            loaded: true,
            durableHeadsByDoc: installed.headsByDoc,
            rootLineage,
            snapshot: {
                ...snapshot,
                authority: active_authority,
                bundle: active_bundle,
            },
        };
    });
}
