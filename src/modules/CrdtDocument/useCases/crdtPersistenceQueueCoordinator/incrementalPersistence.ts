import { logger } from '#/infra/logger/appLogger';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';

import { type DocId } from '../../models/CrdtDocumentTypes';
import { automergeRepository } from '../../repositories/automergeRepository';
import { type CrdtPersistenceSnapshot } from '../../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import {
    EMPTY_PERSISTENCE_AUTHORITY,
    type CrdtPersistenceAuthority,
} from '../../repositories/crdtPersistence/persistenceAuthorityModel';
import { type SaveAllToIdbResult } from '../../repositories/crdtPersistence/saveAllToIdb';
import { type SaveIncrementalsToIdbResult } from '../../repositories/crdtPersistence/saveIncrementalsToIdb';
import {
    type AuthorityCheckResult,
    type FlushOutcome,
    type PendingFullSnapshot,
    type PersistStepOptions,
    type PersistenceAttempt,
} from '../crdtPersistenceQueueTypes';
import { CRDT_PROJECT_COMPACTION_THRESHOLD, crdtProjectCompactionState } from '../crdtProjectCompactionState';
import { crdtPendingChunkFlush } from '../flushCrdtPendingChunks';
import { crdtFullSnapshotPersistence } from '../persistCrdtFullSnapshot';
import { persistDetachedCrdtRoot } from '../persistDetachedCrdtRoot';
import { type ConflictSnapshotWithUnreadable } from '../reconcileConflictUnreadableRecords';
import { crdtPersistenceLoadStateReconciler } from '../reconcileCrdtPersistenceLoadState';
import { sessionUndoWitnessStampPort } from '../sessionUndoWitnessStampPort';

import { queueActiveDocuments } from './activeDocuments';
import { queueAttempts } from './attempts';
import { queueAuthority } from './authority';
import { queueAuthorityResolution } from './authorityResolution';
import { persistenceState } from './state';

/**
 * `flushAutomergeStorageWrites()` can throw `AutomergeStorageFlushError` when
 * a matched write group rolls back. The rAF-scheduled flush the same write
 * would otherwise land under already tolerates that failure (it warns and
 * leaves in-memory state as-is), so this call site tolerates it too rather
 * than aborting the persist before it stamps and serializes whatever is
 * already settled.
 */
function settlePendingWritesBestEffort(): void {
    try {
        flushAutomergeStorageWrites();
    } catch (error) {
        logger.warn('[CrdtPersistence] Failed to settle pending Automerge storage writes before persisting:', error);
    }
}

/**
 * @param settlePendingWrites Force whatever rAF-deferred, unscoped CRDT
 * writes are currently pending (e.g. the action-history entry
 * `executeAppAction` just recorded) to land before anything below reads
 * document bytes — otherwise a debounced save that happens to run before
 * that animation frame would persist stale bytes. The flush this triggers is
 * global, not scoped to this generation. An exact-heads caller (collaboration)
 * passes `false`: forcing a landing here could move the root heads it
 * re-checks once this call returns, so it accepts whatever is already settled
 * instead.
 */
function requiresCompactionForIncremental(authority: CrdtPersistenceAuthority, activeDocIds: DocId[]): boolean {
    if (persistenceState.nextRootLineage !== null && persistenceState.nextRootLineage !== authority.rootLineage) {
        return true;
    }
    if (activeDocIds.length === 0) {
        return persistenceState.persistedBaseDocIds.size > 0;
    }
    return queueActiveDocuments.hasPersistedDocumentShapeChanged(activeDocIds);
}

async function prepareIncrementalAuthority(options: PersistStepOptions): Promise<CrdtPersistenceAuthority | null> {
    const pendingSnapshotResult = await flushPendingFullSnapshot(
        options.generation,
        options.attempt,
        options.allowDetached
    );
    if (pendingSnapshotResult.kind === 'detached') {
        await persistDetachedRoot(options, pendingSnapshotResult.snapshot);
        return null;
    }
    const authorityCheck = await queueAuthorityResolution.ensureAuthorityOrDetached(
        options.generation,
        options.allowDetached
    );
    if (authorityCheck.kind === 'superseded') {
        return null;
    }
    if (authorityCheck.kind === 'detached') {
        await persistDetachedRoot(options, authorityCheck.snapshot);
        return null;
    }
    queueAttempts.recordPersistenceNoop(options.attempt, authorityCheck.authority);
    const pendingChunksResult = await flushPendingChunks(options.generation, options.attempt, options.allowDetached);
    if (pendingChunksResult.kind === 'detached') {
        await persistDetachedRoot(options, pendingChunksResult.snapshot);
        return null;
    }
    if (options.generation !== persistenceState.persistenceGeneration) {
        return null;
    }
    return authorityCheck.authority;
}

async function persistIncrementalCrdtProject(options: PersistStepOptions): Promise<void> {
    if (persistenceState.replacementEpoch !== null) {
        await compactCrdtProject(options);
        return;
    }
    if (persistenceState.detachedTarget !== null) {
        await persistDetachedRoot(options);
        return;
    }

    const authority = await prepareIncrementalAuthority(options);
    if (!authority) {
        return;
    }

    const activeDocIds = queueActiveDocuments.getActiveDocIds();
    if (requiresCompactionForIncremental(authority, activeDocIds)) {
        if (activeDocIds.length > 0 || persistenceState.persistedBaseDocIds.size > 0) {
            await compactCrdtProject(options);
        }
        return;
    }
    if (activeDocIds.length === 0) {
        return;
    }

    if (options.settlePendingWrites) {
        settlePendingWritesBestEffort();
    }
    sessionUndoWitnessStampPort.stamp();

    const captureResult = await crdtPendingChunkFlush.captureAndFlush({
        state: persistenceState,
        generation: options.generation,
        identityEpoch: automergeRepository.getDocumentIdentityEpoch(),
        signal: persistenceState.persistenceAbortController.signal,
        attempt: options.attempt,
        allowDetached: options.allowDetached,
        callbacks: persistenceFlushCallbacks,
    });
    if (captureResult.kind === 'detached') {
        await persistDetachedRoot(options, captureResult.snapshot);
        return;
    }
    if (options.generation !== persistenceState.persistenceGeneration) {
        return;
    }

    if (crdtProjectCompactionState.incrementalSaveCount >= CRDT_PROJECT_COMPACTION_THRESHOLD) {
        await compactCrdtProject(options);
    }
}

async function flushBeforeCompaction(options: PersistStepOptions): Promise<{ ready: boolean; hadFailed: boolean }> {
    const chunkFlush = await flushPendingChunks(options.generation, options.attempt, options.allowDetached);
    if (chunkFlush.kind === 'detached') {
        await persistDetachedRoot(options, chunkFlush.snapshot);
        return { ready: false, hadFailed: false };
    }
    if (options.generation !== persistenceState.persistenceGeneration) {
        return { ready: false, hadFailed: false };
    }

    const hadFailed = persistenceState.pendingFullSnapshot?.generation === options.generation;
    const snapshotFlush = await flushPendingFullSnapshot(options.generation, options.attempt, options.allowDetached);
    if (snapshotFlush.kind === 'detached') {
        await persistDetachedRoot(options, snapshotFlush.snapshot);
        return { ready: false, hadFailed };
    }
    return { ready: options.generation === persistenceState.persistenceGeneration, hadFailed };
}

/** See `persistIncrementalCrdtProject`'s `settlePendingWrites` doc. */
async function compactCrdtProject(options: PersistStepOptions): Promise<void> {
    if (persistenceState.detachedTarget !== null) {
        await persistDetachedRoot(options);
        return;
    }
    if (options.settlePendingWrites) {
        settlePendingWritesBestEffort();
    }

    const failedSnapshot =
        persistenceState.pendingFullSnapshot?.generation === options.generation
            ? persistenceState.pendingFullSnapshot
            : null;
    const preFlush = await flushBeforeCompaction(options);
    if (!preFlush.ready) {
        return;
    }

    // Captures the heads this compaction is about to encode, ahead of the
    // encode and persist below. A persist failure past this point leaves the
    // witness ahead of durable state; `reconcileSessionUndoForProject` clears it on the next boot.
    sessionUndoWitnessStampPort.stamp();

    const captured = await automergeRepository.capturePersistenceBundle();
    if (options.generation !== persistenceState.persistenceGeneration) {
        return;
    }
    if (failedSnapshot && crdtFullSnapshotPersistence.areBundlesEqual(failedSnapshot.bundle, captured.bundle)) {
        return;
    }

    const result = await persistFullSnapshot(
        { generation: options.generation, bundle: captured.bundle, headsByDoc: captured.headsByDoc },
        options.attempt,
        options.allowDetached
    );
    if (result.kind === 'detached') {
        await persistDetachedRoot(options, result.snapshot);
    }
}

function checkConflictDetachedOrMerge({
    expectedAuthority,
    conflict,
    allowDetached,
}: {
    expectedAuthority: CrdtPersistenceAuthority;
    conflict: ConflictSnapshotWithUnreadable;
    allowDetached: boolean;
}): FlushOutcome | null {
    queueAuthority.assertSamePersistenceEpoch(expectedAuthority, conflict.authority);
    if (queueAuthority.isForeignDurableLineage(conflict.authority.rootLineage)) {
        if (persistenceState.rootLineageTransitionFrom !== null || !allowDetached) {
            throw queueAuthority.poisonRootLineageConflict(
                persistenceState.activeRootLineage,
                conflict.authority.rootLineage
            );
        }
        return { kind: 'detached', snapshot: conflict };
    }
    queueAuthority.assertPersistenceConflictCanMerge(expectedAuthority, conflict.authority);
    return null;
}

function detachedOutcomeFromCheck(authorityCheck: AuthorityCheckResult): FlushOutcome | null {
    if (authorityCheck.kind === 'superseded') {
        return { kind: 'done' };
    }
    if (authorityCheck.kind === 'detached') {
        return {
            kind: 'detached',
            snapshot: authorityCheck.snapshot ?? {
                authority: EMPTY_PERSISTENCE_AUTHORITY,
                bundle: null,
            },
        };
    }
    return null;
}

const persistenceFlushCallbacks = {
    ensureAuthorityOrDetached: queueAuthorityResolution.ensureAuthorityOrDetached,
    checkConflictDetachedOrMerge,
    detachedOutcomeFromCheck,
    assertSamePersistenceMembership: queueAuthority.assertSamePersistenceMembership,
    recordPersistenceCommit: queueAttempts.recordPersistenceCommit,
    setCrdtPersistenceAuthority: queueAuthority.setCrdtPersistenceAuthority,
    observeSupersededPersistenceCommit,
    getActiveDocIds: queueActiveDocuments.getActiveDocIds,
};

function flushPendingFullSnapshot(
    generation: number,
    attempt: PersistenceAttempt,
    allowDetached: boolean
): Promise<FlushOutcome> {
    return crdtFullSnapshotPersistence.flushPending({
        state: persistenceState,
        generation,
        attempt,
        allowDetached,
        callbacks: persistenceFlushCallbacks,
    });
}

function persistFullSnapshot(
    pending: PendingFullSnapshot,
    attempt: PersistenceAttempt,
    allowDetached: boolean
): Promise<FlushOutcome> {
    return crdtFullSnapshotPersistence.persist({
        state: persistenceState,
        pending,
        attempt,
        allowDetached,
        callbacks: persistenceFlushCallbacks,
    });
}

function flushPendingChunks(
    generation: number,
    attempt: PersistenceAttempt,
    allowDetached: boolean
): Promise<FlushOutcome> {
    return crdtPendingChunkFlush.flush({
        state: persistenceState,
        generation,
        attempt,
        allowDetached,
        callbacks: persistenceFlushCallbacks,
    });
}

function observeSupersededPersistenceCommit(result: SaveIncrementalsToIdbResult | SaveAllToIdbResult): void {
    crdtPersistenceLoadStateReconciler.observeSupersededPersistenceCommitState(persistenceState, result);
}

const detachedRootCallbacks = {
    recordPersistenceCommit: queueAttempts.recordPersistenceCommit,
    recordPersistenceNoop: queueAttempts.recordPersistenceNoop,
    poisonRootLineageConflict: queueAuthority.poisonRootLineageConflict,
    settlePendingWritesBestEffort,
};

function persistDetachedRoot(
    options: PersistStepOptions,
    initialSnapshot?: CrdtPersistenceSnapshot | null
): Promise<void> {
    return persistDetachedCrdtRoot({
        state: persistenceState,
        options,
        initialSnapshot,
        callbacks: detachedRootCallbacks,
    });
}

export const incrementalPersistence = Object.freeze({
    persistIncrementalCrdtProject,
    compactCrdtProject,
    settlePendingWritesBestEffort,
});
