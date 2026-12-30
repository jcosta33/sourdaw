import { automergeSyncRules } from './automergeSyncProtocolRules';

import type {
    PersistenceBarrierResult,
    RetainedSyncTransition,
    SyncPersistenceTransition,
    SyncTransitionSettlement,
} from './automergeSyncContracts';

function getSyncTransitionFailure(result: SyncTransitionSettlement): Error | null {
    if (!result || result.status !== 'retry-required') {
        return null;
    }
    return automergeSyncRules.toError(result.error);
}

function retainSyncTransition(
    retainedTransitions: Map<SyncPersistenceTransition, RetainedSyncTransition>,
    transition: SyncPersistenceTransition | undefined,
    projectId: string | undefined,
    settlement: RetainedSyncTransition['settlement']
): void {
    if (!transition || !projectId || retainedTransitions.has(transition)) {
        return;
    }
    retainedTransitions.set(transition, { projectId, settlement });
}

function retainStartedSyncTransition(
    retainedTransitions: Map<SyncPersistenceTransition, RetainedSyncTransition>,
    transition: SyncPersistenceTransition | undefined,
    projectId: string | undefined,
    started: { publicationStarted: boolean; persistenceStarted: boolean }
): void {
    if (started.publicationStarted || started.persistenceStarted) {
        retainSyncTransition(retainedTransitions, transition, projectId, 'commit');
    }
}

function getSyncPersistenceFailure(result: PersistenceBarrierResult): Error | null {
    if (result.status === 'failed') {
        return automergeSyncRules.toError(result.error);
    }
    if (result.status === 'superseded') {
        return new Error('CRDT persistence was superseded before durable teardown completed');
    }
    if (result.status === 'skipped') {
        return new Error('CRDT persistence was declined before durable teardown completed');
    }
    return null;
}

async function retryRetainedAbortTransitions(
    retainedTransitions: Map<SyncPersistenceTransition, RetainedSyncTransition>,
    failures: unknown[]
): Promise<void> {
    for (const [transition, retained] of [...retainedTransitions]) {
        if (retained.settlement !== 'abort') {
            continue;
        }
        try {
            const result = await transition.abort();
            const failure = getSyncTransitionFailure(result);
            if (failure) {
                failures.push(failure);
                continue;
            }
            retainedTransitions.delete(transition);
        } catch (error) {
            failures.push(error);
        }
    }
}

function throwSyncRetryFailures(failures: readonly unknown[], message: string): never {
    if (failures.length === 1) {
        throw failures[0];
    }
    throw new AggregateError(failures, message);
}

function throwSyncRetryFailuresIfAny(failures: readonly unknown[], message: string): void {
    if (failures.length > 0) {
        throwSyncRetryFailures(failures, message);
    }
}

export const syncTransitionRetry = {
    getSyncTransitionFailure,
    retainSyncTransition,
    retainStartedSyncTransition,
    getSyncPersistenceFailure,
    retryRetainedAbortTransitions,
    throwSyncRetryFailuresIfAny,
};
