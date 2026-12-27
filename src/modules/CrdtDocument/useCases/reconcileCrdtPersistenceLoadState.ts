import { type DocId } from '../models/CrdtDocumentTypes';
import { type CrdtPersistenceSnapshot } from '../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import {
    EMPTY_PERSISTENCE_AUTHORITY,
    type CrdtPersistenceAuthority,
} from '../repositories/crdtPersistence/persistenceAuthorityModel';
import { type SaveAllToIdbResult } from '../repositories/crdtPersistence/saveAllToIdb';
import { type SaveIncrementalsToIdbResult } from '../repositories/crdtPersistence/saveIncrementalsToIdb';

import { DOC_PREFIX_ROOT } from './crdtDocumentTypes';
import { type CrdtPersistenceQueueState } from './crdtPersistenceQueueTypes';
import { type DetachedRootTarget } from './saveDetachedBranchRoot';

export type LoadCrdtPersistenceOperationResult = {
    loaded: boolean;
    snapshot: CrdtPersistenceSnapshot | null;
    /** Only heads captured while installing this exact durable bundle, before observers run. */
    durableHeadsByDoc?: Map<DocId, string[]>;
    /** The branch the installed root belongs to, which can differ from the stored lineage. */
    rootLineage?: string;
    /** Set when a rollback could not persist unsaved edits on a moved durable root and kept them detached in memory. */
    detachedRecovery?: DetachedRootTarget;
};

export type RollbackPersistenceContext = {
    rootOwnerId: string;
    pendingRelabelFrom: string | null;
    detachedTarget: DetachedRootTarget | null;
};

function canAdoptEmptyPersistenceSnapshot(
    state: CrdtPersistenceQueueState,
    authority: CrdtPersistenceAuthority
): boolean {
    if (
        state.detachedTarget !== null ||
        state.replacementEpoch !== null ||
        state.rootLineageConflict !== null ||
        state.migrationReconciliationRequired ||
        state.migrationMembershipConflict !== null ||
        state.rootLineageTransitionFrom !== null
    ) {
        return false;
    }
    if (
        authority.epoch === EMPTY_PERSISTENCE_AUTHORITY.epoch &&
        authority.revision === EMPTY_PERSISTENCE_AUTHORITY.revision
    ) {
        return true;
    }
    return state.authority === null && authority.rootLineage === state.activeRootLineage;
}

function adoptEmptyPersistenceSnapshot(
    state: CrdtPersistenceQueueState,
    snapshot: CrdtPersistenceSnapshot,
    setAuthority: (authority: CrdtPersistenceAuthority) => void
): void {
    if (!canAdoptEmptyPersistenceSnapshot(state, snapshot.authority)) {
        return;
    }
    const preservedLineage = state.activeRootLineage;
    setAuthority(snapshot.authority);
    state.persistedBaseDocIds.clear();
    if (preservedLineage !== snapshot.authority.rootLineage) {
        state.pendingRelabelFrom = snapshot.authority.rootLineage;
        state.activeRootLineage = preservedLineage;
        state.nextRootLineage = preservedLineage;
    }
}

function adoptLoadedPersistenceSnapshot(
    state: CrdtPersistenceQueueState,
    result: LoadCrdtPersistenceOperationResult,
    snapshot: CrdtPersistenceSnapshot,
    callbacks: {
        adoptSnapshot: (snapshot: CrdtPersistenceSnapshot) => void;
        relabelLoadedRoot: (rootLineage: string) => void;
    }
): void {
    callbacks.adoptSnapshot(snapshot);
    if (result.loaded && result.durableHeadsByDoc) {
        state.exportFrontiers = new Map(result.durableHeadsByDoc);
    }
    if (result.loaded && result.detachedRecovery) {
        state.activeRootLineage = result.detachedRecovery.branchId;
        state.detachedTarget = result.detachedRecovery;
        state.nextRootLineage = null;
        state.rootLineageTransitionFrom = null;
        state.pendingRelabelFrom = null;
        state.exportFrontiers.delete(DOC_PREFIX_ROOT);
    } else if (result.loaded && result.rootLineage !== undefined) {
        callbacks.relabelLoadedRoot(result.rootLineage);
    }
}

function isEmptyDurableAuthority(
    state: CrdtPersistenceQueueState,
    authority: CrdtPersistenceAuthority | null
): boolean {
    return (
        authority !== null &&
        authority.epoch === EMPTY_PERSISTENCE_AUTHORITY.epoch &&
        authority.revision === EMPTY_PERSISTENCE_AUTHORITY.revision &&
        state.persistedBaseDocIds.size === 0
    );
}

function resolveRestoredPendingRelabelFrom(
    state: CrdtPersistenceQueueState,
    context: RollbackPersistenceContext
): string | null {
    if (context.pendingRelabelFrom !== null) {
        return context.pendingRelabelFrom;
    }
    if (
        context.detachedTarget === null &&
        state.replacementEpoch === null &&
        isEmptyDurableAuthority(state, state.authority) &&
        state.authority !== null &&
        state.authority.rootLineage !== context.rootOwnerId
    ) {
        return state.authority.rootLineage;
    }
    return null;
}

function nextRootLineageForRollback(
    state: CrdtPersistenceQueueState,
    context: RollbackPersistenceContext,
    pendingRelabelFrom: string | null
): string | null {
    if (pendingRelabelFrom !== null || state.replacementEpoch !== null) {
        return context.rootOwnerId;
    }
    return null;
}

function restoreRollbackPersistenceContextState(
    state: CrdtPersistenceQueueState,
    context: RollbackPersistenceContext,
    expectedGeneration: number | undefined,
    revokeGeneration: () => number
): void {
    if (expectedGeneration !== undefined && state.persistenceGeneration !== expectedGeneration) {
        return;
    }
    const pendingRelabelFrom = resolveRestoredPendingRelabelFrom(state, context);
    const nextRootLineage = nextRootLineageForRollback(state, context, pendingRelabelFrom);
    revokeGeneration();
    state.activeRootLineage = context.rootOwnerId;
    state.pendingRelabelFrom = pendingRelabelFrom;
    state.detachedTarget = context.detachedTarget;
    state.nextRootLineage = nextRootLineage;
    state.rootLineageTransitionFrom = null;
    state.rootLineageConflict = null;
}

function observeSupersededTransitionCommit(
    state: CrdtPersistenceQueueState,
    authority: CrdtPersistenceAuthority
): void {
    const currentAuthority = state.authority;
    const committedCurrentTransitionSource = authority.rootLineage === state.rootLineageTransitionFrom;
    const advancesKnownAuthority =
        currentAuthority !== null &&
        currentAuthority.epoch === authority.epoch &&
        currentAuthority.rootLineage === authority.rootLineage &&
        currentAuthority.revision < authority.revision;
    if (committedCurrentTransitionSource || advancesKnownAuthority) {
        state.authority = authority;
    }
}

function observeSupersededReplacementCommit(
    state: CrdtPersistenceQueueState,
    authority: CrdtPersistenceAuthority
): boolean {
    if (
        state.replacementEpoch === null ||
        authority.epoch !== state.replacementEpoch ||
        authority.rootLineage !== state.activeRootLineage
    ) {
        return false;
    }
    const advancesAuthority =
        state.authority === null ||
        state.authority.epoch !== authority.epoch ||
        state.authority.revision < authority.revision;
    if (!advancesAuthority) {
        return false;
    }
    state.authority = authority;
    state.replacementEpoch = null;
    state.nextRootLineage = null;
    return true;
}

function observeSupersededRelabelCommit(state: CrdtPersistenceQueueState, authority: CrdtPersistenceAuthority): void {
    const current = state.authority;
    if (
        state.pendingRelabelFrom === null ||
        current === null ||
        authority.epoch !== current.epoch ||
        current.rootLineage !== state.pendingRelabelFrom ||
        authority.rootLineage !== state.activeRootLineage ||
        current.revision >= authority.revision
    ) {
        return;
    }
    state.authority = authority;
    state.pendingRelabelFrom = null;
    state.nextRootLineage = null;
}

function observeSupersededPendingCommit(state: CrdtPersistenceQueueState, authority: CrdtPersistenceAuthority): void {
    if (
        state.rootLineageConflict !== null ||
        state.detachedTarget !== null ||
        state.migrationReconciliationRequired ||
        state.migrationMembershipConflict !== null
    ) {
        return;
    }
    if (observeSupersededReplacementCommit(state, authority)) {
        return;
    }
    observeSupersededRelabelCommit(state, authority);
}

function observeSupersededPersistenceCommitState(
    state: CrdtPersistenceQueueState,
    result: SaveIncrementalsToIdbResult | SaveAllToIdbResult
): void {
    if (result.status !== 'committed') {
        return;
    }
    if (state.rootLineageTransitionFrom !== null) {
        observeSupersededTransitionCommit(state, result.authority);
        return;
    }
    observeSupersededPendingCommit(state, result.authority);
}

export const crdtPersistenceLoadStateReconciler = Object.freeze({
    adoptEmptyPersistenceSnapshot,
    adoptLoadedPersistenceSnapshot,
    restoreRollbackPersistenceContextState,
    observeSupersededPersistenceCommitState,
});
