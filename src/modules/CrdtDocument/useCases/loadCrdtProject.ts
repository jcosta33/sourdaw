import { clone as cloneDoc, getHeads, merge as mergeDocs, type Doc } from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';
import { resetActionReplayAuthority } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { DOC_PREFIX_ROOT, type DocumentBundle } from '../models/CrdtDocumentTypes';
import { automergeRepository } from '../repositories/automergeRepository';
import { branchStateAuthority } from '../repositories/branchStateAuthority';
import { loadPersistenceSnapshotFromIdb } from '../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import { type CrdtPersistenceAuthority } from '../repositories/crdtPersistence/persistenceAuthorityModel';
import { saveAllToIdb, type SaveAllToIdbResult } from '../repositories/crdtPersistence/saveAllToIdb';
import { sanitizePersistedActionHistoryBundle } from '../repositories/sanitizePersistedActionHistoryBundle';
import { branchStore } from '../stores/branchStore';

import { runInBranchTransitionLock } from './crdtBranching/runInBranchTransitionLock';
import { type AdoptInstalledSnapshotInput } from './crdtPersistenceQueueCoordinator';
import { haveSameHeads } from './haveSameHeads';
import { applyLoadedRootOwner } from './reconcileLoadedRootBranch/applyLoadedRootOwner';
import { decideLoadedRootOwner } from './reconcileLoadedRootBranch/decideLoadedRootOwner';
import { isRootOwnerDisputed } from './reconcileLoadedRootBranch/isRootOwnerDisputed';
import { storeLoadedRootList } from './reconcileLoadedRootBranch/storeLoadedRootList';
import { runCrdtPersistenceLoad } from './runCrdtPersistenceLoad';
import { saveDetachedBranchRoot, type DetachedRootTarget } from './saveDetachedBranchRoot';
import { trackProjectLoad } from './trackProjectLoad';
import { whenBranchStateSettled } from './whenBranchStateSettled';

const MAX_SANITIZATION_ATTEMPTS = 3;
const MAX_ROOT_OWNER_ATTEMPTS = MAX_SANITIZATION_ATTEMPTS;

type StoredProject = { bundle: DocumentBundle; authority: CrdtPersistenceAuthority };

type InstalledProject = StoredProject & { headsByDoc: Map<string, string[]> | undefined };

/** `ownerId` is `null` when the list already agreed with the stored lineage. */
type OwnedProject = InstalledProject & { ownerId: string | null; storedLineageBeforeReconcile: string };

type RollbackLocalRoot = {
    branchId: string;
    branchName?: string;
    doc: Doc<unknown>;
    pendingRelabelFrom?: string | null;
    existingDetachedTarget?: DetachedRootTarget | null;
};

/** What to install next: the first read, or the one after another writer won. `null` ends the load. */
type ReadProject = (conflicted: StoredProject | null) => Promise<InstalledProject | null>;

type AdoptInstalledSnapshot = (input: AdoptInstalledSnapshotInput) => void;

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
async function installStoredProject(
    stored: StoredProject,
    canCommit: () => boolean,
    adoptInstalledSnapshot: AdoptInstalledSnapshot
): Promise<InstalledProject | null> {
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
            adoptInstalledSnapshot({
                snapshot: { authority: active.authority, bundle: active.bundle },
                durableHeadsByDoc: headsByDoc,
            });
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
async function storeRootOwner(
    stored: StoredProject,
    ownerId: string,
    adoptInstalledSnapshot: AdoptInstalledSnapshot
): Promise<SaveAllToIdbResult | null> {
    try {
        const saved = await saveAllToIdb(stored.bundle, {
            expectedAuthority: stored.authority,
            nextRootLineage: ownerId,
        });
        if (saved.status === 'committed') {
            adoptInstalledSnapshot({ snapshot: { authority: saved.authority, bundle: stored.bundle } });
        }
        return saved;
    } catch (error) {
        logger.warn('[loadCrdtProject] Could not store the loaded root branch; the next save will:', error);
        return null;
    }
}

/** Store and apply the owner of each read in turn, until no other writer got there first. */
async function resolveRootOwner(
    read: ReadProject,
    canCommit: () => boolean,
    rollbackRootOwnerId: string | undefined,
    adoptInstalledSnapshot: AdoptInstalledSnapshot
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
            const saved = await storeRootOwner(installed, ownerId, adoptInstalledSnapshot);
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
        return { ...installed, authority, ownerId, storedLineageBeforeReconcile: installed.authority.rootLineage };
    }
    throw new Error('[loadCrdtProject] Persisted project kept changing while its root branch was being stored');
}

/**
 * The read that disputed the owner may be half of another tab's switch, so under
 * the transition lock both the stored project and the branch list are read again.
 */
function readSettledProject(canCommit: () => boolean, adoptInstalledSnapshot: AdoptInstalledSnapshot): ReadProject {
    return async () => {
        const snapshot = await loadPersistenceSnapshotFromIdb();
        if (!snapshot?.bundle || !canCommit()) {
            return null;
        }
        branchStateAuthority.hydrateFromDurableState();
        return installStoredProject(
            { bundle: snapshot.bundle, authority: snapshot.authority },
            canCommit,
            adoptInstalledSnapshot
        );
    };
}

/** Keep the branch list in memory: only the stored project is read again. */
function readOverListInMemory(
    installed: InstalledProject,
    canCommit: () => boolean,
    adoptInstalledSnapshot: AdoptInstalledSnapshot
): ReadProject {
    return (conflicted) => {
        if (conflicted) {
            return installStoredProject(conflicted, canCommit, adoptInstalledSnapshot);
        }
        return Promise.resolve<InstalledProject>(installed);
    };
}

/**
 * A disputed owner is decided under the transition lock, except by a rollback,
 * whose own transition holds it and whose list in memory is the one to keep.
 */
function resolveInstalledOwner(
    installed: InstalledProject,
    canCommit: () => boolean,
    rollbackRootOwnerId: string | undefined,
    adoptInstalledSnapshot: AdoptInstalledSnapshot
): Promise<OwnedProject | null> {
    if (rollbackRootOwnerId === undefined && isRootOwnerDisputed(installed.authority.rootLineage)) {
        return runInBranchTransitionLock(() =>
            resolveRootOwner(
                readSettledProject(canCommit, adoptInstalledSnapshot),
                canCommit,
                rollbackRootOwnerId,
                adoptInstalledSnapshot
            )
        );
    }
    return resolveRootOwner(
        readOverListInMemory(installed, canCommit, adoptInstalledSnapshot),
        canCommit,
        rollbackRootOwnerId,
        adoptInstalledSnapshot
    );
}

function hasChangesMissingFromDoc(localDoc: Doc<unknown>, durableDoc: Doc<unknown> | undefined): boolean {
    if (!durableDoc) {
        return true;
    }
    const durableHeads = getHeads(durableDoc).map(String);
    const mergedDoc = mergeDocs(cloneDoc(durableDoc), cloneDoc(localDoc));
    const mergedHeads = getHeads(mergedDoc).map(String);
    return !haveSameHeads(durableHeads, mergedHeads);
}

function getEffectiveRollbackRootOwnerId(
    installedLineage: string,
    rollbackRootOwnerId: string | undefined,
    rollbackLocalRoot: RollbackLocalRoot | undefined
): string | undefined {
    if (rollbackRootOwnerId !== undefined) {
        return rollbackRootOwnerId;
    }
    if (!rollbackLocalRoot?.pendingRelabelFrom) {
        return undefined;
    }
    if (installedLineage !== rollbackLocalRoot.pendingRelabelFrom) {
        return undefined;
    }
    if (branchStore.value?.activeBranchId !== rollbackLocalRoot.branchId) {
        return undefined;
    }
    const storedState = branchStateAuthority.readStoredState();
    if (storedState?.branches.some((branch) => branch.branchId === rollbackLocalRoot.branchId)) {
        return undefined;
    }
    return rollbackLocalRoot.branchId;
}

function buildDetachedFallbackTarget({
    rollbackLocalRoot,
    resolvedTarget,
    durableLineage,
}: {
    rollbackLocalRoot: RollbackLocalRoot;
    resolvedTarget: DetachedRootTarget | null;
    durableLineage: string;
}): DetachedRootTarget {
    const reused = resolvedTarget ?? rollbackLocalRoot.existingDetachedTarget ?? null;
    if (reused) {
        return { ...reused, notifiedDurableLineage: durableLineage };
    }
    const storedState = branchStateAuthority.readStoredState();
    const existing = storedState?.branches.find((branch) => branch.branchId === rollbackLocalRoot.branchId);
    if (existing && existing.rootDocId !== DOC_PREFIX_ROOT) {
        return {
            branchId: existing.branchId,
            docId: existing.rootDocId,
            branchName: existing.name,
            needsListRegistration: false,
            wasCreated: false,
            notifiedDurableLineage: durableLineage,
        };
    }
    const fallbackBranchId = existing?.rootDocId === DOC_PREFIX_ROOT ? crypto.randomUUID() : rollbackLocalRoot.branchId;
    return {
        branchId: fallbackBranchId,
        docId: `branch_${fallbackBranchId}`,
        branchName: rollbackLocalRoot.branchName ? `${rollbackLocalRoot.branchName} (recovered)` : 'Recovered branch',
        needsListRegistration: true,
        wasCreated: true,
        notifiedDurableLineage: durableLineage,
    };
}

type RollbackReconcileOutcome = { owned: OwnedProject; detachedRecovery?: DetachedRootTarget } | null;

function mergeRollbackIntoOutgoingRoot(
    owned: OwnedProject,
    rollbackLocalRoot: RollbackLocalRoot
): RollbackReconcileOutcome {
    const loadedRoot = automergeRepository.getDoc(DOC_PREFIX_ROOT);
    if (loadedRoot) {
        const loadedHeads = getHeads(loadedRoot).map(String);
        const merged = mergeDocs(cloneDoc(loadedRoot), cloneDoc(rollbackLocalRoot.doc));
        if (!haveSameHeads(loadedHeads, getHeads(merged).map(String))) {
            automergeRepository.replaceRootContentPreservingIdentity(merged);
        }
    }
    return { owned };
}

function hasMissingRollbackChanges(rollbackLocalRoot: RollbackLocalRoot): boolean {
    const storedState = branchStateAuthority.readStoredState();
    const existingBranch = storedState?.branches.find((branch) => branch.branchId === rollbackLocalRoot.branchId);
    const outgoingBackingDocId =
        existingBranch && existingBranch.rootDocId !== DOC_PREFIX_ROOT
            ? existingBranch.rootDocId
            : `branch_${rollbackLocalRoot.branchId}`;
    const missingFromRoot = hasChangesMissingFromDoc(
        rollbackLocalRoot.doc,
        automergeRepository.getDoc(DOC_PREFIX_ROOT)
    );
    const missingFromBacking = hasChangesMissingFromDoc(
        rollbackLocalRoot.doc,
        automergeRepository.getDoc(outgoingBackingDocId)
    );
    return missingFromRoot && missingFromBacking;
}

async function applySavedRollbackResult({
    owned,
    rollbackLocalRoot,
    saved,
    canCommit,
    adoptInstalledSnapshot,
}: {
    owned: OwnedProject;
    rollbackLocalRoot: RollbackLocalRoot;
    saved: Extract<Awaited<ReturnType<typeof saveDetachedBranchRoot>>, { status: 'reunited' | 'saved' }>;
    canCommit: () => boolean;
    adoptInstalledSnapshot: AdoptInstalledSnapshot;
}): Promise<RollbackReconcileOutcome> {
    let updatedHeads: Map<string, string[]> | undefined;
    const reloaded = await automergeRepository.loadAll({
        bundle: saved.bundle,
        shouldCommit: canCommit,
        onInstalled: (heads) => {
            updatedHeads = heads;
            adoptInstalledSnapshot({
                snapshot: { authority: saved.authority, bundle: saved.bundle },
                durableHeadsByDoc: heads,
            });
        },
    });
    if (!reloaded || !canCommit()) {
        return null;
    }

    if (saved.status === 'reunited') {
        branchStateAuthority.hydrateFromDurableState();
        return {
            owned: {
                ...owned,
                authority: saved.authority,
                bundle: saved.bundle,
                headsByDoc: updatedHeads ?? owned.headsByDoc,
                ownerId: null,
            },
        };
    }

    const lineageMoved = saved.authority.rootLineage !== owned.authority.rootLineage;
    if (saved.target.wasCreated || lineageMoved) {
        branchStateAuthority.hydrateFromDurableState();
    }
    const sourceName = rollbackLocalRoot.branchName ?? rollbackLocalRoot.branchId;
    notifyUser(
        `Another tab changed the active branch. Your unsaved edits from "${sourceName}" were saved to "${saved.target.branchName}".`,
        'warning'
    );
    return {
        owned: {
            ...owned,
            authority: saved.authority,
            bundle: saved.bundle,
            headsByDoc: updatedHeads ?? owned.headsByDoc,
            ownerId: lineageMoved ? null : owned.ownerId,
        },
    };
}

function fallbackRollbackToDetachedMemory({
    owned,
    rollbackLocalRoot,
    resolvedTarget,
    fallbackError,
}: {
    owned: OwnedProject;
    rollbackLocalRoot: RollbackLocalRoot;
    resolvedTarget: DetachedRootTarget | null;
    fallbackError: unknown;
}): RollbackReconcileOutcome {
    const detachedRecovery = buildDetachedFallbackTarget({
        rollbackLocalRoot,
        resolvedTarget,
        durableLineage: owned.authority.rootLineage,
    });
    automergeRepository.replaceRootContentPreservingIdentity(cloneDoc(rollbackLocalRoot.doc));
    applyLoadedRootOwner(detachedRecovery.branchId);
    const isQuotaError = fallbackError instanceof DOMException && fallbackError.name === 'QuotaExceededError';
    notifyUser(
        isQuotaError
            ? 'Storage is full and another tab changed the active branch. Your edits are kept in this tab until storage is available.'
            : 'Another tab changed the active branch and your edits could not be saved yet. Your edits are kept in this tab until they can be saved.',
        'warning'
    );
    return {
        owned: { ...owned, ownerId: detachedRecovery.branchId },
        detachedRecovery,
    };
}

async function reconcileRollbackLocalRoot(
    owned: OwnedProject,
    rollbackLocalRoot: RollbackLocalRoot,
    canCommit: () => boolean,
    adoptInstalledSnapshot: AdoptInstalledSnapshot
): Promise<RollbackReconcileOutcome> {
    if (
        owned.ownerId === rollbackLocalRoot.branchId ||
        owned.storedLineageBeforeReconcile === rollbackLocalRoot.branchId
    ) {
        return mergeRollbackIntoOutgoingRoot(owned, rollbackLocalRoot);
    }

    if (!hasMissingRollbackChanges(rollbackLocalRoot)) {
        return { owned };
    }

    let resolvedTarget: DetachedRootTarget | null = null;
    let fallbackError: unknown = null;
    try {
        const saved = await saveDetachedBranchRoot({
            localRoot: rollbackLocalRoot.doc,
            localBranchId: rollbackLocalRoot.branchId,
            fallbackBranchName: rollbackLocalRoot.branchName,
            expectedEpoch: owned.authority.epoch,
            existingTarget: rollbackLocalRoot.existingDetachedTarget ?? null,
            initialSnapshot: { authority: owned.authority, bundle: owned.bundle },
            shouldCommit: canCommit,
            onTargetResolved: (target) => {
                resolvedTarget = target;
            },
        });
        if (!canCommit() || saved.status === 'superseded') {
            return null;
        }
        if (saved.status === 'reunited' || saved.status === 'saved') {
            return await applySavedRollbackResult({
                owned,
                rollbackLocalRoot,
                saved,
                canCommit,
                adoptInstalledSnapshot,
            });
        }
    } catch (error) {
        if (!canCommit()) {
            return null;
        }
        fallbackError = error;
        logger.warn('[loadCrdtProject] Could not save unsaved rollback edits to a detached branch:', error);
    }

    return fallbackRollbackToDetachedMemory({ owned, rollbackLocalRoot, resolvedTarget, fallbackError });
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
    /**
     * Unsaved root edits captured before a failed transition, so rollback keeps
     * them on the outgoing branch (or saves them detached when another tab moved
     * the durable root).
     */
    rollbackLocalRoot?: RollbackLocalRoot;
};

export function loadCrdtProject({
    shouldCommit,
    rollbackRootOwnerId,
    rollbackLocalRoot,
}: LoadCrdtProjectInput = {}): Promise<boolean> {
    const isRollback = rollbackRootOwnerId !== undefined || rollbackLocalRoot !== undefined;
    const load = runCrdtPersistenceLoad(async ({ shouldCommit: shouldCommitQueue, adoptInstalledSnapshot }) => {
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
            canCommit,
            adoptInstalledSnapshot
        );
        if (!installed) {
            return superseded;
        }

        const effectiveRollbackRootOwnerId = getEffectiveRollbackRootOwnerId(
            installed.authority.rootLineage,
            rollbackRootOwnerId,
            rollbackLocalRoot
        );
        const owned = await resolveInstalledOwner(
            installed,
            canCommit,
            effectiveRollbackRootOwnerId,
            adoptInstalledSnapshot
        );
        if (!owned) {
            return superseded;
        }

        if (rollbackLocalRoot) {
            const reconciled = await reconcileRollbackLocalRoot(
                owned,
                rollbackLocalRoot,
                canCommit,
                adoptInstalledSnapshot
            );
            if (!reconciled) {
                return superseded;
            }
            return {
                loaded: true,
                durableHeadsByDoc: reconciled.owned.headsByDoc,
                rootLineage: reconciled.owned.ownerId ?? undefined,
                detachedRecovery: reconciled.detachedRecovery,
                snapshot: { authority: reconciled.owned.authority, bundle: reconciled.owned.bundle },
            };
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
