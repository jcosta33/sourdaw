import { load, type Doc } from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';
import { resetActionReplayAuthority } from '#/modules/Command/useCases';

import { createNewerDocumentVersionError } from '../errors/NewerDocumentVersionError';
import { DOC_PREFIX_ROOT } from '../models/CrdtDocumentTypes';
import { automergeRepository } from '../repositories/automergeRepository';
import { branchStateAuthority } from '../repositories/branchStateAuthority';
import { compareIncrementalKeys } from '../repositories/crdtPersistence/compareIncrementalKeys';
import { concatPersistenceBytes } from '../repositories/crdtPersistence/concatPersistenceBytes';
import { loadPersistenceSnapshotFromIdb } from '../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import { saveAllToIdb, type SaveAllToIdbResult } from '../repositories/crdtPersistence/saveAllToIdb';
import { sanitizePersistedActionHistoryBundle } from '../repositories/sanitizePersistedActionHistoryBundle';

import { runInBranchTransitionLock } from './crdtBranching/runInBranchTransitionLock';
import { type AdoptInstalledSnapshotInput, type LoadCrdtPersistenceOperation } from './crdtPersistenceQueueCoordinator';
import { mergeUnreadableStoredData } from './mergeUnreadableStoredData';
import { notifyUnreadableStoredBranches } from './notifyUnreadableStoredBranches';
import { applyLoadedRootOwner } from './reconcileLoadedRootBranch/applyLoadedRootOwner';
import { decideLoadedRootOwner } from './reconcileLoadedRootBranch/decideLoadedRootOwner';
import { isRootOwnerDisputed } from './reconcileLoadedRootBranch/isRootOwnerDisputed';
import { storeLoadedRootList } from './reconcileLoadedRootBranch/storeLoadedRootList';
import { rollbackLocalRootReconciler, type OwnedProject, type RollbackLocalRoot } from './reconcileRollbackLocalRoot';
import { runCrdtPersistenceLoad } from './runCrdtPersistenceLoad';
import { storedProjectSnapshot, type StoredProject } from './storedProjectSnapshot';
import { trackProjectLoad } from './trackProjectLoad';
import { whenBranchStateSettled } from './whenBranchStateSettled';

const MAX_SANITIZATION_ATTEMPTS = 3;
const MAX_ROOT_OWNER_ATTEMPTS = MAX_SANITIZATION_ATTEMPTS;

type InstalledProject = StoredProject & { headsByDoc: Map<string, string[]> | undefined };

type PlaybackContinuity = {
    readonly capturedRoot: Doc<unknown>;
    readonly requiredOwnerId?: string;
};

/** What to install next: the first read, or the one after another writer won. `null` ends the load. */
type ReadProject = (conflicted: StoredProject | null) => Promise<InstalledProject | null>;

type AdoptInstalledSnapshot = (input: AdoptInstalledSnapshotInput) => void;

/** `null` when the load lost the right to commit. */
async function sanitizeStoredProject(stored: StoredProject, canCommit: () => boolean): Promise<StoredProject | null> {
    let { bundle, authority, unreadableRecords, unreadableDocuments } = stored;
    for (let attempt = 0; attempt < MAX_SANITIZATION_ATTEMPTS; attempt++) {
        const sanitized = sanitizePersistedActionHistoryBundle({ bundle });
        bundle = sanitized.bundle;
        if (sanitized.unreadableRecords.size > 0) {
            const merged = mergeUnreadableStoredData(
                { unreadableRecords, unreadableDocuments },
                { unreadableRecords: sanitized.unreadableRecords, unreadableDocuments: sanitized.unreadableDocuments }
            );
            unreadableRecords = merged.unreadableRecords;
            unreadableDocuments = merged.unreadableDocuments;
        }
        if (!sanitized.changed) {
            break;
        }
        if (!canCommit()) {
            return null;
        }

        const persisted = await saveAllToIdb(bundle, {
            expectedAuthority: authority,
            ...storedProjectSnapshot.preservedRecordsOption(unreadableRecords),
        });
        if (persisted.status === 'committed') {
            authority = persisted.authority;
            break;
        }
        if (attempt === MAX_SANITIZATION_ATTEMPTS - 1) {
            throw new Error('[loadCrdtProject] Persisted project kept changing during action-history sanitation');
        }
        const conflicted = storedProjectSnapshot.fromSnapshot(persisted);
        bundle = conflicted.bundle;
        authority = conflicted.authority;
        unreadableRecords = conflicted.unreadableRecords;
        unreadableDocuments = conflicted.unreadableDocuments;
    }
    return { bundle, authority, unreadableRecords, unreadableDocuments };
}

function readNewerRootVersion(root: unknown, maxSupportedDocumentVersion: number): number | null {
    if (typeof root !== 'object' || root === null || Array.isArray(root) || !('version' in root)) {
        return null;
    }
    const { version } = root;
    if (typeof version === 'number' && Number.isInteger(version) && version > maxSupportedDocumentVersion) {
        return version;
    }
    return null;
}

function assertStoredRootDocumentVersion(stored: StoredProject, maxSupportedDocumentVersion: number | undefined): void {
    if (maxSupportedDocumentVersion === undefined || !stored.bundle.has(DOC_PREFIX_ROOT)) {
        return;
    }
    const rootBytes = stored.bundle.get(DOC_PREFIX_ROOT);
    if (!rootBytes) {
        return;
    }
    const incrementalPrefix = `${DOC_PREFIX_ROOT}:incremental:`;
    const incrementalKeys: string[] = [];
    for (const key of stored.bundle.keys()) {
        if (key.startsWith(incrementalPrefix)) {
            incrementalKeys.push(key);
        }
    }
    incrementalKeys.sort(compareIncrementalKeys);
    const incrementalChunks: Uint8Array[] = [];
    for (const key of incrementalKeys) {
        const chunk = stored.bundle.get(key);
        if (chunk) {
            incrementalChunks.push(chunk);
        }
    }
    const combinedBytes = concatPersistenceBytes(rootBytes, incrementalChunks);
    let root: unknown;
    try {
        root = load(combinedBytes);
    } catch (error) {
        logger.warn('[loadCrdtProject] Could not inspect stored root document version:', error);
        return;
    }
    const newerVersion = readNewerRootVersion(root, maxSupportedDocumentVersion);
    if (newerVersion !== null) {
        throw createNewerDocumentVersionError(
            `Project document version ${newerVersion} requires a newer version of Sourdaw`
        );
    }
}

type InstallStoredProjectInput = {
    stored: StoredProject;
    canCommit: () => boolean;
    adoptInstalledSnapshot: AdoptInstalledSnapshot;
    continuity: PlaybackContinuity | undefined;
    maxSupportedDocumentVersion: number | undefined;
};

/** `null` when the load lost the right to commit. */
async function installStoredProject({
    stored,
    canCommit,
    adoptInstalledSnapshot,
    continuity,
    maxSupportedDocumentVersion,
}: InstallStoredProjectInput): Promise<InstalledProject | null> {
    assertStoredRootDocumentVersion(stored, maxSupportedDocumentVersion);
    const active = await sanitizeStoredProject(stored, canCommit);
    if (!active || !canCommit()) {
        return null;
    }
    if (active.unreadableRecords.size > 0 && !active.bundle.has(DOC_PREFIX_ROOT)) {
        throw new Error('[CrdtDocument] Persisted project is missing its root document');
    }

    const installed: { headsByDoc?: Map<string, string[]>; final: StoredProject } = { final: active };
    const preservedRoot =
        continuity !== undefined &&
        (continuity.requiredOwnerId === undefined || active.authority.rootLineage === continuity.requiredOwnerId)
            ? continuity.capturedRoot
            : undefined;
    const committed = await automergeRepository.loadAll({
        bundle: active.bundle,
        allowUnreadableNonRoot: true,
        preservesLivePlayback: preservedRoot !== undefined,
        preservedRoot,
        shouldCommit: canCommit,
        onInstalled: (headsByDoc, workerUnreadableDocIds) => {
            installed.headsByDoc = headsByDoc;
            const isolated = storedProjectSnapshot.isolateDocIdsFromBundle(active, workerUnreadableDocIds ?? []);
            installed.final = { authority: active.authority, ...isolated };
            adoptInstalledSnapshot({
                snapshot: storedProjectSnapshot.buildSnapshot(installed.final),
                durableHeadsByDoc: headsByDoc,
            });
            resetActionReplayAuthority();
        },
    });
    if (!committed || !canCommit()) {
        return null;
    }
    await whenBranchStateSettled();
    return { ...installed.final, headsByDoc: installed.headsByDoc };
}

/** Store the root's owner as its lineage. `null` when storage rejected the write. */
async function storeRootOwner(
    stored: StoredProject,
    ownerId: string,
    adoptInstalledSnapshot: AdoptInstalledSnapshot
): Promise<SaveAllToIdbResult | null> {
    try {
        const saved = await saveAllToIdb(stored.bundle, {
            expectedAuthority: stored.authority,
            nextRootLineage: ownerId,
            ...storedProjectSnapshot.preservedRecordsOption(stored.unreadableRecords),
        });
        if (saved.status === 'committed') {
            adoptInstalledSnapshot({
                snapshot: storedProjectSnapshot.buildSnapshot({ ...stored, authority: saved.authority }),
            });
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
                conflicted = storedProjectSnapshot.fromSnapshot(saved);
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

type ReadSettledProjectInput = {
    canCommit: () => boolean;
    adoptInstalledSnapshot: AdoptInstalledSnapshot;
    continuity: PlaybackContinuity | undefined;
    maxSupportedDocumentVersion: number | undefined;
};

/**
 * The read that disputed the owner may be half of another tab's switch, so under
 * the transition lock both the stored project and the branch list are read again.
 */
function readSettledProject({
    canCommit,
    adoptInstalledSnapshot,
    continuity,
    maxSupportedDocumentVersion,
}: ReadSettledProjectInput): ReadProject {
    return async () => {
        const snapshot = await loadPersistenceSnapshotFromIdb();
        if (!canCommit()) {
            return null;
        }
        const stored = rollbackLocalRootReconciler.toStoredProject(snapshot);
        if (!stored) {
            return null;
        }
        branchStateAuthority.hydrateFromDurableState();
        return installStoredProject({
            stored,
            canCommit,
            adoptInstalledSnapshot,
            continuity,
            maxSupportedDocumentVersion,
        });
    };
}

type ReadOverListInMemoryInput = {
    installed: InstalledProject;
    canCommit: () => boolean;
    adoptInstalledSnapshot: AdoptInstalledSnapshot;
    continuity: PlaybackContinuity | undefined;
    maxSupportedDocumentVersion: number | undefined;
};

/** Keep the branch list in memory: only the stored project is read again. */
function readOverListInMemory({
    installed,
    canCommit,
    adoptInstalledSnapshot,
    continuity,
    maxSupportedDocumentVersion,
}: ReadOverListInMemoryInput): ReadProject {
    return (conflicted) => {
        if (conflicted) {
            return installStoredProject({
                stored: conflicted,
                canCommit,
                adoptInstalledSnapshot,
                continuity,
                maxSupportedDocumentVersion,
            });
        }
        return Promise.resolve<InstalledProject>(installed);
    };
}

type ResolveInstalledOwnerInput = {
    installed: InstalledProject;
    canCommit: () => boolean;
    rollbackRootOwnerId: string | undefined;
    adoptInstalledSnapshot: AdoptInstalledSnapshot;
    continuity: PlaybackContinuity | undefined;
    maxSupportedDocumentVersion: number | undefined;
};

/**
 * A disputed owner is decided under the transition lock, except by a rollback,
 * whose own transition holds it and whose list in memory is the one to keep.
 */
function resolveInstalledOwner({
    installed,
    canCommit,
    rollbackRootOwnerId,
    adoptInstalledSnapshot,
    continuity,
    maxSupportedDocumentVersion,
}: ResolveInstalledOwnerInput): Promise<OwnedProject | null> {
    if (rollbackRootOwnerId === undefined && isRootOwnerDisputed(installed.authority.rootLineage)) {
        return runInBranchTransitionLock(() =>
            resolveRootOwner(
                readSettledProject({ canCommit, adoptInstalledSnapshot, continuity, maxSupportedDocumentVersion }),
                canCommit,
                rollbackRootOwnerId,
                adoptInstalledSnapshot
            )
        );
    }
    return resolveRootOwner(
        readOverListInMemory({ installed, canCommit, adoptInstalledSnapshot, continuity, maxSupportedDocumentVersion }),
        canCommit,
        rollbackRootOwnerId,
        adoptInstalledSnapshot
    );
}

type RunCrdtLoadOperationInput = {
    canCommit: () => boolean;
    adoptInstalledSnapshot: AdoptInstalledSnapshot;
    playbackContinuity: PlaybackContinuity | undefined;
    rollbackRootOwnerId: string | undefined;
    rollbackLocalRoot: RollbackLocalRoot | undefined;
    maxSupportedDocumentVersion: number | undefined;
};

async function runCrdtLoadOperation({
    canCommit,
    adoptInstalledSnapshot,
    playbackContinuity,
    rollbackRootOwnerId,
    rollbackLocalRoot,
    maxSupportedDocumentVersion,
}: RunCrdtLoadOperationInput): ReturnType<LoadCrdtPersistenceOperation> {
    const superseded = { loaded: false, snapshot: null };
    if (!canCommit()) {
        return superseded;
    }

    const snapshot = await loadPersistenceSnapshotFromIdb();
    if (!canCommit()) {
        return superseded;
    }
    const stored = rollbackLocalRootReconciler.toStoredProject(snapshot);
    if (!stored) {
        return { loaded: false, snapshot };
    }

    const installed = await installStoredProject({
        stored,
        canCommit,
        adoptInstalledSnapshot,
        continuity: playbackContinuity,
        maxSupportedDocumentVersion,
    });
    if (!installed) {
        return superseded;
    }

    const effectiveRollbackRootOwnerId = rollbackLocalRootReconciler.getEffectiveOwnerId(
        installed.authority.rootLineage,
        rollbackRootOwnerId,
        rollbackLocalRoot
    );
    const owned = await resolveInstalledOwner({
        installed,
        canCommit,
        rollbackRootOwnerId: effectiveRollbackRootOwnerId,
        adoptInstalledSnapshot,
        continuity: playbackContinuity,
        maxSupportedDocumentVersion,
    });
    if (!owned) {
        return superseded;
    }

    if (rollbackLocalRoot) {
        const reconciled = await rollbackLocalRootReconciler.reconcile(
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
            snapshot: storedProjectSnapshot.buildSnapshot(reconciled.owned),
        };
    }

    if (owned.unreadableDocuments.length > 0 && canCommit()) {
        notifyUnreadableStoredBranches(owned.unreadableDocuments);
    }
    return {
        loaded: true,
        durableHeadsByDoc: owned.headsByDoc,
        rootLineage: owned.ownerId ?? undefined,
        snapshot: storedProjectSnapshot.buildSnapshot(owned),
    };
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
    /** A rollback may restore content that was live when a fork began. */
    preservesLivePlayback?: boolean;
    /** Refuse loading a stored root document whose `version` exceeds this ceiling. */
    maxSupportedDocumentVersion?: number;
};

export function loadCrdtProject({
    shouldCommit,
    rollbackRootOwnerId,
    rollbackLocalRoot,
    preservesLivePlayback = false,
    maxSupportedDocumentVersion,
}: LoadCrdtProjectInput = {}): Promise<boolean> {
    const isRollback = rollbackRootOwnerId !== undefined || rollbackLocalRoot !== undefined;
    // A landed list commit already attributes the reload to the captured branch,
    // while a refused commit needs the durable lineage to prove ownership too.
    let playbackContinuity: PlaybackContinuity | undefined;
    if (preservesLivePlayback && rollbackLocalRoot) {
        playbackContinuity = {
            capturedRoot: rollbackLocalRoot.doc,
            requiredOwnerId: rollbackRootOwnerId === undefined ? rollbackLocalRoot.branchId : undefined,
        };
    }
    const load = runCrdtPersistenceLoad(({ shouldCommit: shouldCommitQueue, adoptInstalledSnapshot }) =>
        runCrdtLoadOperation({
            canCommit: () => shouldCommitQueue() && shouldCommit?.() !== false,
            adoptInstalledSnapshot,
            playbackContinuity,
            rollbackRootOwnerId,
            rollbackLocalRoot,
            maxSupportedDocumentVersion,
        })
    );
    // A rollback's load belongs to the transition that would wait for it.
    return isRollback ? load : trackProjectLoad(load);
}
