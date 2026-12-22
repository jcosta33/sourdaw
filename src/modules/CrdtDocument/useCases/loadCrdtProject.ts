import { logger } from '#/infra/logger/appLogger';
import { resetActionReplayAuthority } from '#/modules/Command/useCases';

import { type DocumentBundle } from '../models/CrdtDocumentTypes';
import { automergeRepository } from '../repositories/automergeRepository';
import { branchStateAuthority } from '../repositories/branchStateAuthority';
import { loadPersistenceSnapshotFromIdb } from '../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import { type CrdtPersistenceAuthority } from '../repositories/crdtPersistence/persistenceAuthorityModel';
import { saveAllToIdb, type SaveAllToIdbResult } from '../repositories/crdtPersistence/saveAllToIdb';
import { sanitizePersistedActionHistoryBundle } from '../repositories/sanitizePersistedActionHistoryBundle';

import { runInBranchTransitionLock } from './crdtBranching/runInBranchTransitionLock';
import { applyLoadedRootOwner } from './reconcileLoadedRootBranch/applyLoadedRootOwner';
import { decideLoadedRootOwner } from './reconcileLoadedRootBranch/decideLoadedRootOwner';
import { isRootOwnerDisputed } from './reconcileLoadedRootBranch/isRootOwnerDisputed';
import { storeLoadedRootList } from './reconcileLoadedRootBranch/storeLoadedRootList';
import { runCrdtPersistenceLoad } from './runCrdtPersistenceLoad';
import { trackProjectLoad } from './trackProjectLoad';
import { whenBranchStateSettled } from './whenBranchStateSettled';

const MAX_SANITIZATION_ATTEMPTS = 3;
const MAX_ROOT_OWNER_ATTEMPTS = MAX_SANITIZATION_ATTEMPTS;

type StoredProject = { bundle: DocumentBundle; authority: CrdtPersistenceAuthority };

type InstalledProject = StoredProject & { headsByDoc: Map<string, string[]> | undefined };

/** `ownerId` is `null` when the list already agreed with the stored lineage. */
type OwnedProject = InstalledProject & { ownerId: string | null };

/** What to install next: the first read, or the one after another writer won. `null` ends the load. */
type ReadProject = (conflicted: StoredProject | null) => Promise<InstalledProject | null>;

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

/** `null` when the load lost the right to commit. */
async function installStoredProject(stored: StoredProject, canCommit: () => boolean): Promise<InstalledProject | null> {
    const active = await sanitizeStoredProject(stored, canCommit);
    if (!active || !canCommit()) {
        return null;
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
        return null;
    }
    // The active branch is only meaningful once the boot recovery has decided who
    // owns the branch list. Read before it, the loaded root can be attributed to
    // a branch an abandoned collaboration session projected.
    await whenBranchStateSettled();
    return { ...active, headsByDoc: installed.headsByDoc };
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

/** Store and apply the owner of each read in turn, until no other writer got there first. */
async function resolveRootOwner(
    read: ReadProject,
    canCommit: () => boolean,
    rollbackRootOwnerId: string | undefined
): Promise<OwnedProject | null> {
    let conflicted: StoredProject | null = null;
    for (let attempt = 0; attempt < MAX_ROOT_OWNER_ATTEMPTS; attempt++) {
        const installed = await read(conflicted);
        if (!installed) {
            return null;
        }

        const ownerId = decideLoadedRootOwner(installed.authority.rootLineage, rollbackRootOwnerId);
        const decidedRevision = branchStateAuthority.captureRevision();
        let authority = installed.authority;
        if (ownerId !== null && ownerId !== authority.rootLineage) {
            if (!canCommit()) {
                return null;
            }
            const saved = await storeRootOwner(installed, ownerId);
            if (!canCommit()) {
                return null;
            }
            if (saved?.status === 'conflict') {
                conflicted = { bundle: saved.bundle, authority: saved.authority };
                continue;
            }
            authority = saved?.authority ?? authority;
        }
        if (ownerId !== null) {
            // A superseded load must not name its owner in the list that replaced this one.
            if (!canCommit()) {
                return null;
            }
            applyLoadedRootOwner(ownerId);
        }
        // Only once storage names the owner too: a list ahead of the lineage
        // would dispute the root again. A rollback commits its own list.
        if (ownerId !== null && ownerId === authority.rootLineage && rollbackRootOwnerId === undefined) {
            const listStored = await storeLoadedRootList(decidedRevision);
            if (!canCommit()) {
                return null;
            }
            if (!listStored) {
                applyLoadedRootOwner(ownerId);
            }
        }
        return { ...installed, authority, ownerId };
    }
    throw new Error('[loadCrdtProject] Persisted project kept changing while its root branch was being stored');
}

/**
 * The read that disputed the owner may be half of another tab's switch, so under
 * the transition lock both the stored project and the branch list are read again.
 */
function readSettledProject(canCommit: () => boolean): ReadProject {
    return async () => {
        const snapshot = await loadPersistenceSnapshotFromIdb();
        if (!snapshot?.bundle || !canCommit()) {
            return null;
        }
        branchStateAuthority.hydrateFromDurableState();
        return installStoredProject({ bundle: snapshot.bundle, authority: snapshot.authority }, canCommit);
    };
}

/** Keep the branch list in memory: only the stored project is read again. */
function readOverListInMemory(installed: InstalledProject, canCommit: () => boolean): ReadProject {
    return (conflicted) =>
        conflicted ? installStoredProject(conflicted, canCommit) : Promise.resolve<InstalledProject>(installed);
}

/**
 * A disputed owner is decided under the transition lock, except by a rollback,
 * whose own transition holds it and whose list in memory is the one to keep.
 */
function resolveInstalledOwner(
    installed: InstalledProject,
    canCommit: () => boolean,
    rollbackRootOwnerId: string | undefined
): Promise<OwnedProject | null> {
    if (rollbackRootOwnerId === undefined && isRootOwnerDisputed(installed.authority.rootLineage)) {
        return runInBranchTransitionLock(() =>
            resolveRootOwner(readSettledProject(canCommit), canCommit, rollbackRootOwnerId)
        );
    }
    return resolveRootOwner(readOverListInMemory(installed, canCommit), canCommit, rollbackRootOwnerId);
}

/**
 * Load a CRDT project from persistence (IndexedDB).
 * Returns true if a project was loaded, false if none was found.
 */
type LoadCrdtProjectInput = {
    shouldCommit?: () => boolean;
    /**
     * Set by the rollback of a branch transition whose list commit landed, to
     * the branch this tab held the root for when it started. The list in memory
     * is then right, and storage still names the failed target.
     */
    rollbackRootOwnerId?: string;
};

export function loadCrdtProject({ shouldCommit, rollbackRootOwnerId }: LoadCrdtProjectInput = {}): Promise<boolean> {
    const isRollback = rollbackRootOwnerId !== undefined;
    const load = runCrdtPersistenceLoad(async ({ shouldCommit: shouldCommitQueue }) => {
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

        const installed = await installStoredProject(
            { bundle: snapshot.bundle, authority: snapshot.authority },
            canCommit
        );
        if (!installed) {
            return superseded;
        }

        const owned = await resolveInstalledOwner(installed, canCommit, rollbackRootOwnerId);
        if (!owned) {
            return superseded;
        }
        return {
            loaded: true,
            durableHeadsByDoc: owned.headsByDoc,
            rootLineage: owned.ownerId ?? undefined,
            snapshot: { authority: owned.authority, bundle: owned.bundle },
        };
    });
    // A rollback's load belongs to the transition that would wait for it.
    return isRollback ? load : trackProjectLoad(load);
}
