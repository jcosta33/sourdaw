import { clone as cloneDoc, getHeads, merge as mergeDocs, type Doc } from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { DOC_PREFIX_ROOT } from '../models/CrdtDocumentTypes';
import { automergeRepository } from '../repositories/automergeRepository';
import { branchStateAuthority } from '../repositories/branchStateAuthority';
import { type CrdtPersistenceSnapshot } from '../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import { settleMergedDuplicateClipIds } from '../repositories/settleMergedDuplicateClipIds';
import { branchStore } from '../stores/branchStore';

import { type AdoptInstalledSnapshotInput } from './crdtPersistenceQueueCoordinator';
import { haveSameHeads } from './haveSameHeads';
import { applyLoadedRootOwner } from './reconcileLoadedRootBranch/applyLoadedRootOwner';
import { saveDetachedBranchRoot, type DetachedRootTarget } from './saveDetachedBranchRoot';
import { storedProjectSnapshot, type StoredProject } from './storedProjectSnapshot';

export type RollbackLocalRoot = {
    branchId: string;
    branchName?: string;
    doc: Doc<unknown>;
    pendingRelabelFrom?: string | null;
    existingDetachedTarget?: DetachedRootTarget | null;
    preservesLivePlayback?: boolean;
};

export type OwnedProject = StoredProject & {
    headsByDoc: Map<string, string[]> | undefined;
    ownerId: string | null;
    storedLineageBeforeReconcile: string;
};

export type RollbackReconcileOutcome = { owned: OwnedProject; detachedRecovery?: DetachedRootTarget } | null;

type AdoptInstalledSnapshot = (input: AdoptInstalledSnapshotInput) => void;

function hasChangesMissingFromDoc(localDoc: Doc<unknown>, durableDoc: Doc<unknown> | undefined): boolean {
    if (!durableDoc) {
        return true;
    }
    const durableHeads = getHeads(durableDoc).map(String);
    const mergedDoc = mergeDocs(cloneDoc(durableDoc), cloneDoc(localDoc));
    const mergedHeads = getHeads(mergedDoc).map(String);
    return !haveSameHeads(durableHeads, mergedHeads);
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

function mergeRollbackIntoOutgoingRoot(
    owned: OwnedProject,
    rollbackLocalRoot: RollbackLocalRoot
): RollbackReconcileOutcome {
    const loadedRoot = automergeRepository.getDoc(DOC_PREFIX_ROOT);
    if (loadedRoot) {
        const loadedHeads = getHeads(loadedRoot).map(String);
        const merged = settleMergedDuplicateClipIds(mergeDocs(cloneDoc(loadedRoot), cloneDoc(rollbackLocalRoot.doc)));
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
    const savedStored = storedProjectSnapshot.fromSnapshot(saved);
    const preservedRoot =
        rollbackLocalRoot.preservesLivePlayback === true &&
        saved.authority.rootLineage === rollbackLocalRoot.branchId
            ? rollbackLocalRoot.doc
            : undefined;
    let finalStored = savedStored;
    const reloaded = await automergeRepository.loadAll({
        bundle: savedStored.bundle,
        allowUnreadableNonRoot: true,
        preservesLivePlayback: preservedRoot !== undefined,
        preservedRoot,
        shouldCommit: canCommit,
        onInstalled: (heads, workerUnreadableDocIds) => {
            updatedHeads = heads;
            const isolated = storedProjectSnapshot.isolateDocIdsFromBundle(savedStored, workerUnreadableDocIds ?? []);
            finalStored = { authority: savedStored.authority, ...isolated };
            adoptInstalledSnapshot({
                snapshot: storedProjectSnapshot.buildSnapshot(finalStored),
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
                ...finalStored,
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
            ...finalStored,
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

function getEffectiveRollbackRootOwnerId(
    installedLineage: string,
    rollbackRootOwnerId: string | undefined,
    rollbackLocalRoot: RollbackLocalRoot | undefined
): string | undefined {
    if (rollbackRootOwnerId !== undefined) {
        return rollbackRootOwnerId;
    }
    if (!rollbackLocalRoot?.pendingRelabelFrom || installedLineage !== rollbackLocalRoot.pendingRelabelFrom) {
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

function toStoredProjectFromSnapshot(snapshot: CrdtPersistenceSnapshot | null): StoredProject | null {
    if (!snapshot || (snapshot.bundle === null && !snapshot.unreadableRecords?.size)) {
        return null;
    }
    if ((snapshot.unreadableRecords?.size ?? 0) > 0 && !snapshot.bundle?.has(DOC_PREFIX_ROOT)) {
        throw new Error('[CrdtDocument] Persisted project is missing its root document');
    }
    return storedProjectSnapshot.fromSnapshot({ ...snapshot, bundle: snapshot.bundle ?? new Map() });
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
            initialSnapshot: storedProjectSnapshot.buildSnapshot(owned),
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

export const rollbackLocalRootReconciler = Object.freeze({
    getEffectiveOwnerId: getEffectiveRollbackRootOwnerId,
    toStoredProject: toStoredProjectFromSnapshot,
    reconcile: reconcileRollbackLocalRoot,
});
