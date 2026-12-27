import {
    readPreparedOwner,
    type PreparedAudioBufferMetadata,
    type PreparedAudioBufferOwner,
    type PreparedSerializedAudioBuffer,
} from '../transformers/audioBufferPersistenceIdentity';

import {
    abortRejectedPreparedTransition,
    hasProjectReservation,
    isRuntimeSlotAvailableForPersist,
    publishPreparedRuntime,
    recordActivePersistenceRevision,
    removeActivePersistenceRevision,
    type PreparedAudioBufferLifecycleState,
    type PreparedMutationSettlement,
    type PreparedPcmInvalidationWitness,
    type PreparedPcmPublicationAuthority,
    type RuntimeOwner,
} from './preparedAudioBufferLifecycleState';
import { isValidPreparedAudioBufferPair, serializedBuffersEqual } from './preparedAudioBufferOwnership';
import { type PreparedPersistenceAttempt } from './preparedAudioBufferPersistenceAttempts';
import {
    abortPreparedTransaction,
    awaitPreparedRequest,
    awaitPreparedTransaction,
    type PreparedTransaction,
} from './preparedAudioBufferTransactions';

export async function discardTemporaryLeaseIfExact(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    leaseId: string,
    persistenceRevision: string
): Promise<void> {
    const database = await state.host.openDatabase();
    const transaction = database.transaction([state.host.bufferStoreName, state.host.metadataStoreName], 'readwrite');
    const tracked = state.transactions.track(id, 'reconciliation', transaction);
    try {
        const metadataStore = transaction.objectStore(state.host.metadataStoreName);
        const metadata = await awaitPreparedRequest(
            metadataStore.get(id) as IDBRequest<PreparedAudioBufferMetadata | undefined>
        );
        const owner = readPreparedOwner(metadata);
        if (
            owner !== 'invalid' &&
            owner?.status === 'temporary' &&
            owner.leaseId === leaseId &&
            owner.persistenceRevision === persistenceRevision
        ) {
            transaction.objectStore(state.host.bufferStoreName).delete(id);
            metadataStore.delete(id);
        }
        await awaitPreparedTransaction(transaction);
    } finally {
        state.transactions.untrack(id, tracked);
    }
}

export type PreparedPersistenceFailure = {
    status: 'failed';
    reason: string;
};

export type PreparedPersistenceResult =
    PreparedPersistenceFailure | { status: 'persisted'; bufferId: string; leaseId: string };

export type PreparedPersistenceProgress = {
    admittedProjectEpoch?: number;
    admittedReservationEpoch?: number;
    admittedToken?: number;
    attempt?: PreparedPersistenceAttempt;
    generation?: number;
    mutationSettlement?: PreparedMutationSettlement;
    activePersistenceRevision?: string;
};

export type PreparedPersistenceAdmission = {
    id: string;
    leaseId: string;
    data: PreparedSerializedAudioBuffer;
    admittedOwner: RuntimeOwner | undefined;
    admittedProjectEpoch: number;
    admittedReservationEpoch: number | undefined;
    admittedToken: number;
    generation: number;
    mutationSettlement: PreparedMutationSettlement;
    publicationAuthority: PreparedPcmPublicationAuthority;
    persistenceRevision: string;
    committedPersistenceRevision: string;
    progress: PreparedPersistenceProgress;
};

export type PreparedPersistenceStart =
    | { kind: 'failed'; result: PreparedPersistenceFailure }
    | { kind: 'admitted'; admission: PreparedPersistenceAdmission };

type PreparedPersistencePrimaryResult =
    { kind: 'superseded' } | { kind: 'reconcile' } | { kind: 'complete'; result: PreparedPersistenceResult };

type PreparedPersistenceWriteOutcome =
    | {
          kind: 'written';
          committedData: PreparedSerializedAudioBuffer;
          wroteTemporaryRow: boolean;
      }
    | { kind: 'result'; result: PreparedPersistencePrimaryResult };

type PreparedPersistenceExistingRow = {
    data: PreparedSerializedAudioBuffer | undefined;
    metadata: PreparedAudioBufferMetadata | undefined;
    owner: PreparedAudioBufferOwner | 'invalid' | null;
};

type PreparedPersistenceRetryRow = {
    data: PreparedSerializedAudioBuffer | undefined;
    metadata: PreparedAudioBufferMetadata | undefined;
    owner: PreparedAudioBufferOwner;
};

type PreparedPersistencePrimaryContext = {
    state: PreparedAudioBufferLifecycleState;
    admission: PreparedPersistenceAdmission;
    transaction: IDBTransaction;
    bufferStore: IDBObjectStore;
    metadataStore: IDBObjectStore;
};

export async function writePreparedPersistencePrimaryPhase(
    state: PreparedAudioBufferLifecycleState,
    admission: PreparedPersistenceAdmission
): Promise<PreparedPersistencePrimaryResult> {
    let trackedTransaction: PreparedTransaction | undefined;
    try {
        const database = await state.host.openDatabase();
        if (!state.host.isDurableMutationCurrent(admission.id, admission.generation)) {
            return { kind: 'superseded' };
        }
        const transaction = database.transaction(
            [state.host.bufferStoreName, state.host.metadataStoreName],
            'readwrite'
        );
        trackedTransaction = state.transactions.track(admission.id, 'persistence', transaction);
        const bufferStore = transaction.objectStore(state.host.bufferStoreName);
        const metadataStore = transaction.objectStore(state.host.metadataStoreName);
        const [existingData, existingMetadata] = await Promise.all([
            awaitPreparedRequest(
                bufferStore.get(admission.id) as IDBRequest<PreparedSerializedAudioBuffer | undefined>
            ),
            awaitPreparedRequest(
                metadataStore.get(admission.id) as IDBRequest<PreparedAudioBufferMetadata | undefined>
            ),
        ]);
        if (
            state.projectEpoch !== admission.admittedProjectEpoch ||
            hasProjectReservation(state, admission.id) ||
            state.projectReservationEpochById.get(admission.id) !== admission.admittedReservationEpoch
        ) {
            await abortPreparedTransaction(transaction);
        }
        const context: PreparedPersistencePrimaryContext = {
            state,
            admission,
            transaction,
            bufferStore,
            metadataStore,
        };
        const existingOwner = readPreparedOwner(existingMetadata);
        let outcome: PreparedPersistenceWriteOutcome;
        if (isRetryingExactPreparedLease(existingOwner, admission.leaseId)) {
            outcome = await retryExactPreparedLease(context, {
                data: existingData,
                metadata: existingMetadata,
                owner: existingOwner,
            });
        } else {
            outcome = await writeNewPreparedLease(context, {
                data: existingData,
                metadata: existingMetadata,
                owner: existingOwner,
            });
        }
        if (outcome.kind === 'result') {
            return outcome.result;
        }
        return await completePreparedPersistencePrimaryWrite(context, outcome.committedData, outcome.wroteTemporaryRow);
    } finally {
        state.transactions.untrack(admission.id, trackedTransaction);
    }
}

function isRetryingExactPreparedLease(
    owner: PreparedAudioBufferOwner | 'invalid' | null,
    leaseId: string
): owner is PreparedAudioBufferOwner {
    return owner !== null && owner !== 'invalid' && owner.status === 'temporary' && owner.leaseId === leaseId;
}

async function retryExactPreparedLease(
    context: PreparedPersistencePrimaryContext,
    existing: PreparedPersistenceRetryRow
): Promise<PreparedPersistenceWriteOutcome> {
    const { state, admission, metadataStore, transaction } = context;
    const { id, leaseId, data, publicationAuthority, persistenceRevision } = admission;
    const { data: existingData, metadata: existingMetadata, owner: existingOwner } = existing;
    if (
        existingData === undefined ||
        existingMetadata === undefined ||
        !isValidPreparedAudioBufferPair(existingData, existingMetadata)
    ) {
        await awaitPreparedTransaction(transaction);
        return {
            kind: 'result',
            result: {
                kind: 'complete',
                result: { status: 'failed', reason: 'Prepared audio PCM metadata is invalid.' },
            },
        };
    }
    if (!serializedBuffersEqual(existingData, data)) {
        await awaitPreparedTransaction(transaction);
        return {
            kind: 'result',
            result: {
                kind: 'complete',
                result: { status: 'failed', reason: 'Prepared audio retry does not match its durable PCM.' },
            },
        };
    }
    let invalidationWitness: PreparedPcmInvalidationWitness;
    if (
        existingOwner.persistenceRevision !== undefined &&
        publicationAuthority.acceptsRead(existingOwner.persistenceRevision)
    ) {
        invalidationWitness = {
            kind: 'read',
            persistenceRevision: existingOwner.persistenceRevision,
        };
    } else {
        invalidationWitness = { kind: 'preserve' };
    }
    if (
        !state.host.isDurableMutationCurrent(id, admission.generation) ||
        !publicationAuthority.invalidate(invalidationWitness)
    ) {
        await abortRejectedPreparedTransition(transaction);
        return { kind: 'result', result: { kind: 'superseded' } };
    }
    if (existingOwner.persistenceRevision === undefined) {
        metadataStore.put(
            {
                ...existingMetadata,
                preparedOwner: { ...existingOwner, persistenceRevision },
            } satisfies PreparedAudioBufferMetadata,
            id
        );
    } else {
        admission.committedPersistenceRevision = existingOwner.persistenceRevision;
        const activePersistenceRevision = admission.progress.activePersistenceRevision;
        if (activePersistenceRevision !== admission.committedPersistenceRevision) {
            if (activePersistenceRevision !== undefined) {
                removeActivePersistenceRevision(state, id, leaseId, activePersistenceRevision);
            }
            admission.progress.activePersistenceRevision = admission.committedPersistenceRevision;
            recordActivePersistenceRevision(state, id, leaseId, admission.progress.activePersistenceRevision);
        }
    }
    await awaitPreparedTransaction(transaction);
    return { kind: 'written', committedData: existingData, wroteTemporaryRow: false };
}

function isReplaceablePreparedLeaseOwner(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    existingOwner: PreparedAudioBufferOwner | 'invalid' | null,
    admittedOwner: RuntimeOwner | undefined
): boolean {
    if (existingOwner === null || existingOwner === 'invalid') {
        return false;
    }
    if (existingOwner.status !== 'temporary') {
        return false;
    }
    if (state.persistenceAttempts.isLeaseActive(id, existingOwner.leaseId)) {
        return true;
    }
    if (admittedOwner?.kind !== 'prepared') {
        return false;
    }
    if (admittedOwner.status !== 'temporary') {
        return false;
    }
    return admittedOwner.leaseId === existingOwner.leaseId;
}

async function writeNewPreparedLease(
    context: PreparedPersistencePrimaryContext,
    existing: PreparedPersistenceExistingRow
): Promise<PreparedPersistenceWriteOutcome> {
    const { state, admission, transaction, bufferStore, metadataStore } = context;
    const { id, leaseId, data, admittedOwner, persistenceRevision, publicationAuthority } = admission;
    const occupied = existing.data !== undefined || existing.metadata !== undefined;
    const existingOwner = existing.owner;
    const replaceableActiveOwner = isReplaceablePreparedLeaseOwner(state, id, existingOwner, admittedOwner);
    if (!isRuntimeSlotAvailableForPersist(state, id, leaseId) || (occupied && !replaceableActiveOwner)) {
        await awaitPreparedTransaction(transaction);
        return {
            kind: 'result',
            result: {
                kind: 'complete',
                result: { status: 'failed', reason: 'Prepared audio buffer ID is already occupied.' },
            },
        };
    }
    if (
        !state.host.isDurableMutationCurrent(id, admission.generation) ||
        !publicationAuthority.invalidate({ kind: 'preserve' })
    ) {
        await abortRejectedPreparedTransition(transaction);
        return { kind: 'result', result: { kind: 'superseded' } };
    }
    bufferStore.put(data, id);
    metadataStore.put(
        {
            lastAccessed: data.lastAccessed,
            preparedOwner: {
                schemaVersion: 1,
                createdAtMs: Date.now(),
                leaseId,
                persistenceRevision,
                status: 'temporary',
            },
            sizeInBytes: data.sizeInBytes,
        } satisfies PreparedAudioBufferMetadata,
        id
    );
    await awaitPreparedTransaction(transaction);
    return { kind: 'written', committedData: data, wroteTemporaryRow: true };
}

async function completePreparedPersistencePrimaryWrite(
    context: PreparedPersistencePrimaryContext,
    committedData: PreparedSerializedAudioBuffer,
    wroteTemporaryRow: boolean
): Promise<PreparedPersistencePrimaryResult> {
    const { state, admission } = context;
    const {
        id,
        leaseId,
        admittedProjectEpoch,
        admittedReservationEpoch,
        admittedToken,
        generation,
        publicationAuthority,
    } = admission;
    if (hasProjectReservation(state, id) || state.projectReservationEpochById.get(id) !== admittedReservationEpoch) {
        if (wroteTemporaryRow) {
            await discardTemporaryLeaseIfExact(state, id, leaseId, admission.persistenceRevision);
        }
        return {
            kind: 'complete',
            result: { status: 'failed', reason: 'Prepared audio buffer ID is reserved by the project.' },
        };
    }
    if (!state.host.isDurableMutationCurrent(id, generation)) {
        return { kind: 'reconcile' };
    }
    const currentOwner = state.runtimeOwnerById.get(id);
    if (
        state.projectEpoch === admittedProjectEpoch &&
        !hasProjectReservation(state, id) &&
        state.projectReservationEpochById.get(id) === admittedReservationEpoch &&
        currentOwner?.token === admittedToken &&
        isRuntimeSlotAvailableForPersist(state, id, leaseId)
    ) {
        if (
            !publishPreparedRuntime(state, {
                authority: publicationAuthority,
                id,
                leaseId,
                status: 'temporary',
                buffer: state.host.createRuntimeBuffer(committedData),
                lastAccessed: committedData.lastAccessed,
                persistenceRevision: admission.committedPersistenceRevision,
                origin: 'commit',
            })
        ) {
            return { kind: 'superseded' };
        }
    }
    return { kind: 'complete', result: { status: 'persisted', bufferId: id, leaseId } };
}
