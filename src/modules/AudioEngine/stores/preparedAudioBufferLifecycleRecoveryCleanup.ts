import {
    readDurableAudioBufferRevision,
    readPreparedOwner,
    type PreparedAudioBufferMetadata,
    type PreparedSerializedAudioBuffer,
} from '../transformers/audioBufferPersistenceIdentity';

import { hasProjectReservation, type PreparedAudioBufferLifecycleState } from './preparedAudioBufferLifecycleState';
import {
    readPreparedAudioRecoveryRecord,
    type PreparedAudioBufferRecoveryRecord,
} from './preparedAudioBufferOwnership';
import { awaitPreparedRequest, awaitPreparedTransaction } from './preparedAudioBufferTransactions';

type PreparedRecoveryCleanupDecision = {
    shouldDelete: boolean;
    result: 'deleted' | 'failed' | 'superseded';
    deletedFinalRecovery?: PreparedAudioBufferRecoveryRecord;
};

type PreparedRecoveryCleanupInput = {
    state: PreparedAudioBufferLifecycleState;
    id: string;
    revision: string;
    persistenceRevision: string;
    recovery: PreparedAudioBufferRecoveryRecord | null;
    currentData: PreparedSerializedAudioBuffer | undefined;
    currentMetadata: PreparedAudioBufferMetadata | undefined;
};

function classifyPreparedRecoveryCleanup(input: PreparedRecoveryCleanupInput): PreparedRecoveryCleanupDecision {
    const { state, id, revision, persistenceRevision, recovery, currentData, currentMetadata } = input;
    if (recovery?.id !== id || recovery.revision !== revision) {
        return { shouldDelete: false, result: 'failed' };
    }
    if (currentData === undefined && currentMetadata === undefined) {
        return { shouldDelete: true, result: 'deleted', deletedFinalRecovery: recovery };
    }
    if (currentData === undefined || currentMetadata === undefined) {
        return { shouldDelete: false, result: 'failed' };
    }
    if (!isCurrentPreparedRecoveryPairUsable(state, currentData, currentMetadata)) {
        return { shouldDelete: false, result: 'failed' };
    }
    const currentOwner = readPreparedOwner(currentMetadata);
    if (currentOwner === null) {
        return { shouldDelete: true, result: 'deleted' };
    }
    if (currentOwner !== 'invalid' && currentOwner.persistenceRevision !== persistenceRevision) {
        return { shouldDelete: true, result: 'superseded' };
    }
    return { shouldDelete: false, result: 'failed' };
}

function isCurrentPreparedRecoveryPairUsable(
    state: PreparedAudioBufferLifecycleState,
    currentData: PreparedSerializedAudioBuffer,
    currentMetadata: PreparedAudioBufferMetadata
): boolean {
    return (
        (state.host.isValidSerializedBuffer(currentData) &&
            Number.isFinite(currentMetadata.lastAccessed) &&
            currentMetadata.sizeInBytes === currentData.sizeInBytes) ||
        readDurableAudioBufferRevision(currentData, currentMetadata) !== null
    );
}

function isPreparedRecoveryReservationLost(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    admittedReservationEpoch: number | undefined
): boolean {
    return hasProjectReservation(state, id) || state.projectReservationEpochById.get(id) !== admittedReservationEpoch;
}

async function restoreDeletedPreparedRecovery(
    state: PreparedAudioBufferLifecycleState,
    database: IDBDatabase,
    id: string,
    deletedFinalRecovery: PreparedAudioBufferRecoveryRecord
): Promise<void> {
    const reconciliation = database.transaction(state.host.recoveryStoreName, 'readwrite');
    const reconciliationStore = reconciliation.objectStore(state.host.recoveryStoreName);
    const currentRecovery = await awaitPreparedRequest(reconciliationStore.get(id) as IDBRequest<unknown>);
    if (currentRecovery === undefined) {
        reconciliationStore.put(deletedFinalRecovery, id);
    }
    await awaitPreparedTransaction(reconciliation);
}

export async function deletePreparedRecoveryIfExact(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    revision: string,
    persistenceRevision: string
): Promise<'deleted' | 'failed' | 'superseded'> {
    const admittedReservationEpoch = state.projectReservationEpochById.get(id);
    const database = await state.host.openDatabase();
    if (hasProjectReservation(state, id)) {
        return 'failed';
    }
    const transaction = database.transaction(
        [state.host.bufferStoreName, state.host.metadataStoreName, state.host.recoveryStoreName],
        'readwrite'
    );
    const tracked = state.transactions.track(id, 'recovery-cleanup', transaction);
    try {
        const bufferStore = transaction.objectStore(state.host.bufferStoreName);
        const metadataStore = transaction.objectStore(state.host.metadataStoreName);
        const recoveryStore = transaction.objectStore(state.host.recoveryStoreName);
        const [recoveryValue, currentData, currentMetadata] = await Promise.all([
            awaitPreparedRequest(recoveryStore.get(id) as IDBRequest<unknown>),
            awaitPreparedRequest(bufferStore.get(id) as IDBRequest<PreparedSerializedAudioBuffer | undefined>),
            awaitPreparedRequest(metadataStore.get(id) as IDBRequest<PreparedAudioBufferMetadata | undefined>),
        ]);
        const recovery = readPreparedAudioRecoveryRecord(recoveryValue);
        const decision = classifyPreparedRecoveryCleanup({
            state,
            id,
            revision,
            persistenceRevision,
            recovery,
            currentData,
            currentMetadata,
        });
        if (decision.shouldDelete) {
            recoveryStore.delete(id);
        }
        await awaitPreparedTransaction(transaction);
        if (
            decision.result === 'deleted' &&
            decision.deletedFinalRecovery !== undefined &&
            isPreparedRecoveryReservationLost(state, id, admittedReservationEpoch)
        ) {
            await restoreDeletedPreparedRecovery(state, database, id, decision.deletedFinalRecovery);
            return 'failed';
        }
        return decision.result;
    } finally {
        state.transactions.untrack(id, tracked);
    }
}
