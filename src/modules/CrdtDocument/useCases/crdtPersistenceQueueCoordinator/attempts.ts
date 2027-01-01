import {
    EMPTY_PERSISTENCE_AUTHORITY,
    type CrdtPersistenceAuthority,
} from '../../repositories/crdtPersistence/persistenceAuthorityModel';
import { type CrdtPersistenceDurableDisposition, type PersistenceAttempt } from '../crdtPersistenceQueueTypes';

import { persistenceState } from './state';
import { type CrdtPersistenceBarrierResult } from './types';

function createPersistenceAttempt(): PersistenceAttempt {
    return { durable: { write: 'none' } };
}

function recordPersistenceNoop(attempt: PersistenceAttempt, authority: CrdtPersistenceAuthority): void {
    if (attempt.durable.write === 'none') {
        attempt.durable = { write: 'noop', authority };
    }
}

function recordPersistenceCommit(
    attempt: PersistenceAttempt,
    authority: CrdtPersistenceAuthority,
    generation: number
): void {
    attempt.durable = { write: 'committed', authority };
    persistenceState.lastCommittedSave = { generation, authority };
}

function getSuccessfulBarrierResult(
    attempt: PersistenceAttempt,
    expectedRootHeads?: readonly string[]
): CrdtPersistenceBarrierResult {
    let durable: Exclude<CrdtPersistenceDurableDisposition, { write: 'none' }>;
    if (attempt.durable.write === 'none') {
        durable = { write: 'noop', authority: persistenceState.authority ?? EMPTY_PERSISTENCE_AUTHORITY };
    } else {
        durable = attempt.durable;
    }
    if (expectedRootHeads) {
        return {
            status: 'settled',
            mode: 'exact',
            expectedRootHeads: Array.from(expectedRootHeads),
            durable,
        };
    }
    return { status: 'settled', mode: 'ordinary', durable };
}

export const queueAttempts = Object.freeze({
    createPersistenceAttempt,
    recordPersistenceNoop,
    recordPersistenceCommit,
    getSuccessfulBarrierResult,
});
