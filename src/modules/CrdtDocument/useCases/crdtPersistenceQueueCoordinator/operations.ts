import { automergeRepository } from '../../repositories/automergeRepository';
import { loadPersistenceSnapshotFromIdb } from '../../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import {
    EMPTY_PERSISTENCE_AUTHORITY,
    type CrdtPersistenceAuthority,
} from '../../repositories/crdtPersistence/persistenceAuthorityModel';
import { isBranchStateLockAvailable } from '../../repositories/isBranchStateLockAvailable';
import { branchTransitionHold } from '../crdtBranching/branchTransitionHold';
import { runWithBranchPersistenceLock } from '../crdtBranching/runWithBranchPersistenceLock';
import { DOC_PREFIX_ROOT } from '../crdtDocumentTypes';
import { inFlightProjectLoads } from '../inFlightProjectLoads';
import {
    crdtPersistenceLoadStateReconciler,
    type LoadCrdtPersistenceOperationResult,
} from '../reconcileCrdtPersistenceLoadState';
import { whenProjectLoadsSettled } from '../whenProjectLoadsSettled';

import { queueAttempts } from './attempts';
import { queueAuthority } from './authority';
import { incrementalPersistence } from './incrementalPersistence';
import { persistenceState } from './state';
import {
    type AdoptInstalledSnapshotInput,
    type CrdtPersistenceBarrierOperation,
    type CrdtPersistenceBarrierResult,
    type CrdtPersistenceOperation,
    type LoadCrdtPersistenceOperation,
} from './types';

async function runWithQueueLock<TResult>(
    generation: number,
    runQueued: () => Promise<TResult>,
    onSuperseded: () => TResult
): Promise<TResult> {
    if (inFlightProjectLoads.size > 0) {
        await whenProjectLoadsSettled();
        if (generation !== persistenceState.persistenceGeneration) {
            return onSuperseded();
        }
    }
    return runWithBranchPersistenceLock(async () => {
        if (generation !== persistenceState.persistenceGeneration) {
            return onSuperseded();
        }
        return runQueued();
    });
}

/**
 * Run a cross-store lifecycle on the same tail as autosave and explicit CRDT
 * persistence. The caller may publish one exact repository revision and then
 * persist it without an autosave entering between those two steps.
 */
function runCrdtPersistenceBarrier(operation: CrdtPersistenceBarrierOperation): Promise<CrdtPersistenceBarrierResult> {
    const generation = persistenceState.persistenceGeneration;
    const attempt = queueAttempts.createPersistenceAttempt();
    function enqueue(): Promise<CrdtPersistenceBarrierResult> {
        const run = persistenceState.operationTail
            .then(async () => {
                if (generation !== persistenceState.persistenceGeneration) {
                    return { status: 'superseded', durable: attempt.durable } satisfies CrdtPersistenceBarrierResult;
                }
                const barrier: { invoked: boolean; result: CrdtPersistenceBarrierResult | null } = {
                    invoked: false,
                    result: null,
                };
                await operation({
                    persistCurrentProject: async (expectedRootHeads) => {
                        barrier.invoked = true;
                        let result: CrdtPersistenceBarrierResult;
                        try {
                            if (!expectedRootHeads) {
                                await incrementalPersistence.persistIncrementalCrdtProject({
                                    generation,
                                    settlePendingWrites: true,
                                    attempt,
                                    allowDetached: true,
                                });
                            } else {
                                await automergeRepository.transactSnapshot(async (snapshotTransaction) => {
                                    automergeRepository.reserveSnapshotTransactionDocuments(snapshotTransaction, [
                                        DOC_PREFIX_ROOT,
                                    ]);
                                    assertExpectedRootHeads(expectedRootHeads);
                                    // The caller demands the root's exact heads survive this
                                    // persist unmoved, so this call must not force this
                                    // generation's own deferred writes to land: doing so could
                                    // move the root heads the assert below re-checks.
                                    await incrementalPersistence.persistIncrementalCrdtProject({
                                        generation,
                                        settlePendingWrites: false,
                                        attempt,
                                        allowDetached: false,
                                    });
                                    assertExpectedRootHeads(expectedRootHeads);
                                });
                            }
                        } catch (error) {
                            result = { status: 'failed', durable: attempt.durable, error };
                            barrier.result = result;
                            return result;
                        }
                        if (generation === persistenceState.persistenceGeneration) {
                            result = queueAttempts.getSuccessfulBarrierResult(attempt, expectedRootHeads);
                        } else {
                            result = { status: 'superseded', durable: attempt.durable };
                        }
                        barrier.result = result;
                        return result;
                    },
                });
                if (!barrier.invoked) {
                    return {
                        status: 'skipped',
                        reason: 'operation-declined',
                        durable: { write: 'none' },
                    } satisfies CrdtPersistenceBarrierResult;
                }
                return barrier.result ?? queueAttempts.getSuccessfulBarrierResult(attempt);
            })
            .catch((error: unknown) => {
                return { status: 'failed', durable: attempt.durable, error } satisfies CrdtPersistenceBarrierResult;
            });
        persistenceState.operationTail = run.then(
            () => undefined,
            () => undefined
        );
        return run;
    }

    if (!isBranchStateLockAvailable()) {
        return enqueue();
    }
    if (branchTransitionHold.hasActiveHold()) {
        return branchTransitionHold.retainActiveHold(enqueue);
    }
    return runWithQueueLock(
        generation,
        enqueue,
        () => ({ status: 'superseded', durable: attempt.durable }) satisfies CrdtPersistenceBarrierResult
    );
}

/** Serialize persistence operations and reset private lifecycle state. */
function runCrdtPersistenceOperation(
    operation: CrdtPersistenceOperation,
    expectedRootHeads?: readonly string[]
): Promise<void> {
    if (typeof operation === 'object') {
        queueAuthority.beginRootLineageTransition(operation);
        return Promise.resolve();
    }
    const generation = persistenceState.persistenceGeneration;
    const attempt = queueAttempts.createPersistenceAttempt();
    function enqueue(): Promise<void> {
        const run = persistenceState.operationTail.then(async () => {
            if (generation !== persistenceState.persistenceGeneration) {
                await noOpPersistenceOperation();
                return undefined;
            }
            assertExpectedRootHeads(expectedRootHeads);
            // An exact-heads caller (collaboration) must not have this generation's
            // own deferred writes forced to land here: that could move the root
            // heads the assert below re-checks.
            const settlePendingWrites = expectedRootHeads === undefined;
            if (operation === 'compact') {
                await incrementalPersistence.compactCrdtProject({
                    generation,
                    settlePendingWrites,
                    attempt,
                    allowDetached: settlePendingWrites,
                });
            } else {
                await incrementalPersistence.persistIncrementalCrdtProject({
                    generation,
                    settlePendingWrites,
                    attempt,
                    allowDetached: settlePendingWrites,
                });
            }
            assertExpectedRootHeads(expectedRootHeads);
            return undefined;
        });
        persistenceState.operationTail = run.then(
            () => undefined,
            () => undefined
        );
        return run;
    }

    if (!isBranchStateLockAvailable()) {
        return enqueue();
    }
    if (branchTransitionHold.hasActiveHold()) {
        return branchTransitionHold.retainActiveHold(enqueue);
    }
    return runWithQueueLock(generation, enqueue, () => undefined);
}

function assertExpectedRootHeads(expectedRootHeads?: readonly string[]): void {
    if (!expectedRootHeads) {
        return;
    }
    const current = Array.from(automergeRepository.getHeads(DOC_PREFIX_ROOT) ?? [], String).toSorted();
    const expected = Array.from(expectedRootHeads, String).toSorted();
    if (current.length !== expected.length || current.some((head, index) => head !== expected[index])) {
        throw new Error('[CrdtPersistence] Root revision changed before exact collaboration persistence completed');
    }
}

/** Revoke old writes, then load and adopt one persistence snapshot behind their settled tail. */
function runCrdtPersistenceLoad(operation: LoadCrdtPersistenceOperation): Promise<boolean> {
    const previousOperationTail = persistenceState.operationTail;
    const generation = queueAuthority.revokePersistenceGeneration();
    function shouldCommit(): boolean {
        return generation === persistenceState.persistenceGeneration;
    }
    function adoptInstalledSnapshot({ snapshot, durableHeadsByDoc }: AdoptInstalledSnapshotInput): void {
        if (!shouldCommit()) {
            return;
        }
        queueAuthority.adoptPersistenceSnapshot(snapshot);
        if (durableHeadsByDoc) {
            persistenceState.exportFrontiers = new Map(durableHeadsByDoc);
        }
    }
    const run = previousOperationTail.then(async () => {
        if (!shouldCommit()) {
            return false;
        }

        let result: LoadCrdtPersistenceOperationResult;
        try {
            result = await operation({ shouldCommit, adoptInstalledSnapshot });
        } catch (error) {
            if (!shouldCommit()) {
                return false;
            }
            throw error;
        }
        if (!shouldCommit()) {
            return false;
        }
        if (result.snapshot) {
            if (!result.loaded && result.snapshot.bundle === null) {
                crdtPersistenceLoadStateReconciler.adoptEmptyPersistenceSnapshot(
                    persistenceState,
                    result.snapshot,
                    queueAuthority.setCrdtPersistenceAuthority
                );
            } else {
                crdtPersistenceLoadStateReconciler.adoptLoadedPersistenceSnapshot(
                    persistenceState,
                    result,
                    result.snapshot,
                    {
                        adoptSnapshot: queueAuthority.adoptPersistenceSnapshot,
                        relabelLoadedRoot: queueAuthority.relabelLoadedRoot,
                    }
                );
            }
        }
        return result.loaded;
    });
    persistenceState.operationTail = run.then(
        () => undefined,
        () => undefined
    );
    return run;
}

/**
 * The durable authority as storage holds it right now, read behind the queue.
 *
 * Queued on `operationTail` so a save still in flight cannot land between the
 * read and the caller acting on it, and never the cached `authority`: the point
 * of the read is to learn what another realm may have written.
 */
function readDurablePersistenceAuthority(): Promise<CrdtPersistenceAuthority> {
    const run = persistenceState.operationTail.then(async () => {
        incrementalPersistence.settlePendingWritesBestEffort();
        const snapshot = await loadPersistenceSnapshotFromIdb();
        return snapshot?.authority ?? EMPTY_PERSISTENCE_AUTHORITY;
    });
    persistenceState.operationTail = run.then(
        () => undefined,
        () => undefined
    );
    return run;
}

function noOpPersistenceOperation(): Promise<void> {
    return Promise.resolve();
}

export const queueOperations = Object.freeze({
    runBarrier: runCrdtPersistenceBarrier,
    runOperation: runCrdtPersistenceOperation,
    runLoad: runCrdtPersistenceLoad,
    readDurableAuthority: readDurablePersistenceAuthority,
});
