import { type DocId, type DocumentBundle } from '../models/CrdtDocumentTypes';
import { automergeRepository } from '../repositories/automergeRepository';
import { type CrdtPersistenceAuthority } from '../repositories/crdtPersistence/persistenceAuthorityModel';
import {
    saveIncrementalsToIdb,
    type SaveIncrementalsToIdbResult,
} from '../repositories/crdtPersistence/saveIncrementalsToIdb';

import {
    type AuthorityCheckResult,
    type CrdtPersistenceQueueState,
    type FlushOutcome,
    type PendingIncrementalChunk,
    type PersistenceAttempt,
} from './crdtPersistenceQueueTypes';
import { crdtProjectCompactionState } from './crdtProjectCompactionState';
import {
    reconcileConflictUnreadableRecords,
    type ConflictSnapshotWithUnreadable,
} from './reconcileConflictUnreadableRecords';

type FlushPendingChunksCallbacks = {
    ensureAuthorityOrDetached: (generation: number, allowDetached: boolean) => Promise<AuthorityCheckResult>;
    checkConflictDetachedOrMerge: (input: {
        expectedAuthority: CrdtPersistenceAuthority;
        conflict: ConflictSnapshotWithUnreadable;
        allowDetached: boolean;
    }) => FlushOutcome | null;
    detachedOutcomeFromCheck: (authorityCheck: AuthorityCheckResult) => FlushOutcome | null;
    assertSamePersistenceMembership: (localDocumentIds: Iterable<DocId>, durableBundle: DocumentBundle) => void;
    recordPersistenceCommit: (
        attempt: PersistenceAttempt,
        authority: CrdtPersistenceAuthority,
        generation: number
    ) => void;
    setCrdtPersistenceAuthority: (authority: CrdtPersistenceAuthority) => void;
    observeSupersededPersistenceCommit: (result: SaveIncrementalsToIdbResult) => void;
    getActiveDocIds: () => DocId[];
};

function prunePendingChunks(state: CrdtPersistenceQueueState, generation: number): void {
    const activeDocIds = new Set(automergeRepository.getDocIds());
    for (let index = state.pendingChunks.length - 1; index >= 0; index--) {
        const pending = state.pendingChunks[index];
        if (pending && pending.generation === generation && !pending.inFlight && !activeDocIds.has(pending.id)) {
            state.pendingChunks.splice(index, 1);
            state.exportFrontiers.delete(pending.id);
        }
    }
}

function removePendingChunk(state: CrdtPersistenceQueueState, pending: PendingIncrementalChunk): void {
    const index = state.pendingChunks.indexOf(pending);
    if (index >= 0) {
        state.pendingChunks.splice(index, 1);
    }
}

async function mergeChunkFlushConflict({
    state,
    generation,
    chunks,
    expectedAuthority,
    conflict,
    allowDetached,
    callbacks,
}: {
    state: CrdtPersistenceQueueState;
    generation: number;
    chunks: readonly PendingIncrementalChunk[];
    expectedAuthority: CrdtPersistenceAuthority;
    conflict: Extract<SaveIncrementalsToIdbResult, { status: 'conflict' }>;
    allowDetached: boolean;
    callbacks: FlushPendingChunksCallbacks;
}): Promise<FlushOutcome | null> {
    const detached = callbacks.checkConflictDetachedOrMerge({ expectedAuthority, conflict, allowDetached });
    if (detached) {
        return detached;
    }
    const localDocumentIds = new Set(callbacks.getActiveDocIds());
    for (const { id } of chunks) {
        localDocumentIds.add(id);
    }
    const { readableBundle, applyUnreadableState } = reconcileConflictUnreadableRecords({
        state,
        localDocumentIds,
        conflict,
    });
    callbacks.assertSamePersistenceMembership(localDocumentIds, readableBundle);
    applyUnreadableState();
    await automergeRepository.mergeBundle(readableBundle, {
        shouldCommit: () => generation === state.persistenceGeneration,
    });
    if (generation !== state.persistenceGeneration) {
        return { kind: 'done' };
    }
    state.authority = conflict.authority;
    return null;
}

async function runChunkFlushLoop({
    state,
    generation,
    chunks,
    attempt,
    allowDetached,
    callbacks,
}: {
    state: CrdtPersistenceQueueState;
    generation: number;
    chunks: readonly PendingIncrementalChunk[];
    attempt: PersistenceAttempt;
    allowDetached: boolean;
    callbacks: FlushPendingChunksCallbacks;
}): Promise<FlushOutcome | 'committed'> {
    const generationSignal = state.persistenceAbortController.signal;
    while (generation === state.persistenceGeneration) {
        const authorityCheck = await callbacks.ensureAuthorityOrDetached(generation, allowDetached);
        const earlyOutcome = callbacks.detachedOutcomeFromCheck(authorityCheck);
        if (earlyOutcome || authorityCheck.kind !== 'ready') {
            return earlyOutcome ?? { kind: 'done' };
        }
        const expectedAuthority = authorityCheck.authority;
        const result: SaveIncrementalsToIdbResult = await saveIncrementalsToIdb(
            chunks.map(({ id, chunk }) => ({ id, chunk })),
            { expectedAuthority, signal: generationSignal }
        );
        if (result.status === 'committed') {
            callbacks.recordPersistenceCommit(attempt, result.authority, generation);
        }
        if (generation !== state.persistenceGeneration) {
            callbacks.observeSupersededPersistenceCommit(result);
            return { kind: 'done' };
        }
        if (result.status === 'committed') {
            callbacks.setCrdtPersistenceAuthority(result.authority);
            return 'committed';
        }
        const conflictOutcome = await mergeChunkFlushConflict({
            state,
            generation,
            chunks,
            expectedAuthority,
            conflict: result,
            allowDetached,
            callbacks,
        });
        if (conflictOutcome) {
            return conflictOutcome;
        }
    }
    return { kind: 'done' };
}

async function flushPendingChunks({
    state,
    generation,
    attempt,
    allowDetached,
    callbacks,
}: {
    state: CrdtPersistenceQueueState;
    generation: number;
    attempt: PersistenceAttempt;
    allowDetached: boolean;
    callbacks: FlushPendingChunksCallbacks;
}): Promise<FlushOutcome> {
    prunePendingChunks(state, generation);
    const chunks = state.pendingChunks.filter((pending) => pending.generation === generation && !pending.inFlight);
    if (chunks.length === 0) {
        return { kind: 'done' };
    }
    for (const pending of chunks) {
        pending.inFlight = true;
    }

    const generationSignal = state.persistenceAbortController.signal;
    try {
        const outcome = await runChunkFlushLoop({
            state,
            generation,
            chunks,
            attempt,
            allowDetached,
            callbacks,
        });
        if (outcome !== 'committed') {
            return outcome;
        }
    } catch (error) {
        if (generation !== state.persistenceGeneration && generationSignal.aborted) {
            return { kind: 'done' };
        }
        throw error;
    } finally {
        for (const pending of chunks) {
            pending.inFlight = false;
            if (pending.generation !== state.persistenceGeneration) {
                removePendingChunk(state, pending);
            }
        }
    }

    if (generation !== state.persistenceGeneration) {
        return { kind: 'done' };
    }
    for (const pending of chunks) {
        removePendingChunk(state, pending);
    }
    // Every chunk in the atomic transaction is non-empty and committed here.
    crdtProjectCompactionState.incrementalSaveCount += chunks.length;
    return { kind: 'done' };
}

async function captureAndFlushIncrementalChunks({
    state,
    generation,
    identityEpoch,
    signal,
    attempt,
    allowDetached,
    callbacks,
}: {
    state: CrdtPersistenceQueueState;
    generation: number;
    identityEpoch: number;
    signal: AbortSignal;
    attempt: PersistenceAttempt;
    allowDetached: boolean;
    callbacks: FlushPendingChunksCallbacks;
}): Promise<FlushOutcome> {
    const { exportFrontiers, pendingChunks } = state;
    const captured = await automergeRepository
        .capturePersistenceIncrementals(exportFrontiers, signal)
        .catch((error: unknown) => {
            if (signal.aborted || identityEpoch !== automergeRepository.getDocumentIdentityEpoch()) {
                return [];
            }
            throw error;
        });
    const superseded = signal.aborted || generation !== state.persistenceGeneration;
    if (superseded || identityEpoch !== automergeRepository.getDocumentIdentityEpoch()) {
        if (attempt.durable.write === 'noop') {
            attempt.durable = { write: 'none' };
        }
        if (superseded) {
            return { kind: 'done' };
        }
        throw new Error('[CrdtPersistence] Document identity changed during incremental capture');
    }
    for (const { id, heads, chunk } of captured) {
        if (chunk.length > 0) {
            pendingChunks.push({ generation, id, chunk, inFlight: false });
        }
        exportFrontiers.set(id, heads);
    }
    return flushPendingChunks({ state, generation, attempt, allowDetached, callbacks });
}

export const crdtPendingChunkFlush = Object.freeze({
    flush: flushPendingChunks,
    captureAndFlush: captureAndFlushIncrementalChunks,
});
