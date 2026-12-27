import {
    readPreparedOwner,
    requiresPromotionReconciliation,
    type PreparedAudioBufferMetadata,
    type PreparedAudioBufferOwner,
    type PreparedSerializedAudioBuffer,
} from '../transformers/audioBufferPersistenceIdentity';

import {
    writePreparedPersistencePrimaryPhase,
    type PreparedPersistenceAdmission,
    type PreparedPersistenceFailure,
    type PreparedPersistenceProgress,
    type PreparedPersistenceResult,
    type PreparedPersistenceStart,
} from './preparedAudioBufferLifecyclePersistenceWrite';
import {
    PreparedAudioStoragePhaseUnavailableError,
    beginMutationSettlement,
    captureMutationSequence,
    failureReason,
    finishMutationSettlement,
    hasProjectReservation,
    isMutationSequenceCurrent,
    isRuntimeSlotAvailableForPersist,
    nextToken,
    publishPreparedRuntime,
    recordActivePersistenceRevision,
    removeActivePersistenceRevision,
    waitForLaterMutationSettlements,
    waitForPromotionSettlements,
    type PreparedAudioBufferLifecycleState,
    type PreparedPcmPublicationAuthority,
    type RunPreparedAudioStoragePhase,
    type RuntimeOwner,
} from './preparedAudioBufferLifecycleState';
import { isValidPreparedAudioBufferPair, preparedIdentityFailure } from './preparedAudioBufferOwnership';
import { awaitPreparedRequest, awaitPreparedTransaction } from './preparedAudioBufferTransactions';

export type PreparedRuntimeSnapshot = {
    buffer: AudioBuffer;
    lastAccessed: number;
    owner: PreparedAudioBufferOwner;
};

export type PersistPreparedAudioBufferInput = {
    data: PreparedSerializedAudioBuffer;
    id: string;
    leaseId: string;
};

export async function readDurableOwner(
    state: PreparedAudioBufferLifecycleState,
    id: string
): Promise<PreparedAudioBufferOwner | null | 'invalid'> {
    const database = await state.host.openDatabase();
    const transaction = database.transaction(state.host.metadataStoreName, 'readonly');
    const metadata = await awaitPreparedRequest(
        transaction.objectStore(state.host.metadataStoreName).get(id) as IDBRequest<
            PreparedAudioBufferMetadata | undefined
        >
    );
    await awaitPreparedTransaction(transaction);
    return readPreparedOwner(metadata);
}

export async function readPreparedRuntimeSnapshot(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    leaseId: string
): Promise<PreparedRuntimeSnapshot | undefined> {
    const database = await state.host.openDatabase();
    const transaction = database.transaction([state.host.bufferStoreName, state.host.metadataStoreName], 'readonly');
    const [data, metadata] = await Promise.all([
        awaitPreparedRequest(
            transaction.objectStore(state.host.bufferStoreName).get(id) as IDBRequest<
                PreparedSerializedAudioBuffer | undefined
            >
        ),
        awaitPreparedRequest(
            transaction.objectStore(state.host.metadataStoreName).get(id) as IDBRequest<
                PreparedAudioBufferMetadata | undefined
            >
        ),
    ]);
    await awaitPreparedTransaction(transaction);
    if (!data || !metadata || !isValidPreparedAudioBufferPair(data, metadata)) {
        return undefined;
    }
    const owner = readPreparedOwner(metadata);
    if (owner === null || owner === 'invalid' || owner.leaseId !== leaseId) {
        return undefined;
    }
    return {
        buffer: state.host.createRuntimeBuffer(data),
        lastAccessed: metadata.lastAccessed,
        owner,
    };
}

export async function persist(
    state: PreparedAudioBufferLifecycleState,
    input: PersistPreparedAudioBufferInput,
    runStoragePhase: RunPreparedAudioStoragePhase
): Promise<PreparedPersistenceResult> {
    const progress: PreparedPersistenceProgress = {};
    try {
        const start = beginPreparedPersistence(state, input, progress);
        if (start.kind === 'failed') {
            return start.result;
        }
        const admission = start.admission;
        const primary = await runStoragePhase(() => writePreparedPersistencePrimaryPhase(state, admission));
        if (primary.kind === 'superseded') {
            return { status: 'failed', reason: 'Prepared audio persistence was superseded.' };
        }
        if (primary.kind === 'complete') {
            return primary.result;
        }
        return await reconcilePreparedPersistence(state, admission, runStoragePhase);
    } catch (error) {
        return handlePreparedPersistenceFailure(state, input.id, progress, error);
    } finally {
        finishPreparedPersistence(state, input.id, input.leaseId, progress);
    }
}

type PreparedPersistenceReconciliationResult =
    { kind: 'retry' } | { kind: 'wait-for-promotions' } | { kind: 'complete'; result: PreparedPersistenceResult };

function beginPreparedPersistence(
    state: PreparedAudioBufferLifecycleState,
    { data, id, leaseId }: PersistPreparedAudioBufferInput,
    progress: PreparedPersistenceProgress
): PreparedPersistenceStart {
    const invalidIdentity = preparedIdentityFailure(id, leaseId);
    if (invalidIdentity) {
        return { kind: 'failed', result: { status: 'failed', reason: invalidIdentity } };
    }
    if (hasProjectReservation(state, id)) {
        return {
            kind: 'failed',
            result: { status: 'failed', reason: 'Prepared audio buffer ID is reserved by the project.' },
        };
    }
    if (!isRuntimeSlotAvailableForPersist(state, id, leaseId)) {
        return {
            kind: 'failed',
            result: { status: 'failed', reason: 'Prepared audio buffer ID is already occupied.' },
        };
    }

    const mutationSettlement = beginMutationSettlement(state, id);
    progress.mutationSettlement = mutationSettlement;
    state.transactions.abort(id, 'promotion');
    state.transactions.abort(id, 'reclamation');
    const publicationAuthority = state.host.capturePcmPublicationAuthority(id);
    const admittedOwner = state.runtimeOwnerById.get(id);
    const admittedToken = nextToken(state);
    progress.admittedToken = admittedToken;
    if (admittedOwner?.kind === 'prepared') {
        state.runtimeOwnerById.set(id, { ...admittedOwner, reservationLeaseId: leaseId, token: admittedToken });
    } else {
        state.runtimeOwnerById.set(id, { kind: 'reservation', leaseId, token: admittedToken });
    }
    const admittedProjectEpoch = state.projectEpoch;
    progress.admittedProjectEpoch = admittedProjectEpoch;
    const admittedReservationEpoch = state.projectReservationEpochById.get(id);
    progress.admittedReservationEpoch = admittedReservationEpoch;
    const generation = state.host.claimDurableMutation(id);
    progress.generation = generation;
    const attempt = state.persistenceAttempts.register(id, generation, leaseId);
    progress.attempt = attempt;
    const persistenceRevision = crypto.randomUUID();
    progress.activePersistenceRevision = persistenceRevision;
    recordActivePersistenceRevision(state, id, leaseId, persistenceRevision);
    return {
        kind: 'admitted',
        admission: {
            id,
            leaseId,
            data,
            admittedOwner,
            admittedProjectEpoch,
            admittedReservationEpoch,
            admittedToken,
            generation,
            mutationSettlement,
            publicationAuthority,
            persistenceRevision,
            committedPersistenceRevision: persistenceRevision,
            progress,
        },
    };
}

async function reconcilePreparedPersistence(
    state: PreparedAudioBufferLifecycleState,
    admission: PreparedPersistenceAdmission,
    runStoragePhase: RunPreparedAudioStoragePhase
): Promise<PreparedPersistenceResult> {
    for (;;) {
        await state.persistenceAttempts.waitForSuperseding(admission.id, admission.generation);
        await waitForLaterMutationSettlements(state, admission.id, admission.mutationSettlement.sequence);
        const sequenceWitness = captureMutationSequence(state, admission.id);
        const reconciliation = await runStoragePhase(() =>
            reconcilePreparedPersistencePhase(state, admission, sequenceWitness)
        );
        if (reconciliation.kind === 'retry') {
            continue;
        }
        if (reconciliation.kind === 'wait-for-promotions') {
            await waitForPromotionSettlements(state, admission.id);
            continue;
        }
        return reconciliation.result;
    }
}

async function reconcilePreparedPersistencePhase(
    state: PreparedAudioBufferLifecycleState,
    admission: PreparedPersistenceAdmission,
    sequenceWitness: number
): Promise<PreparedPersistenceReconciliationResult> {
    const { id, leaseId } = admission;
    if (!isMutationSequenceCurrent(state, id, sequenceWitness)) {
        return { kind: 'retry' };
    }
    const owner = await readDurableOwner(state, id);
    if (!isMutationSequenceCurrent(state, id, sequenceWitness)) {
        return { kind: 'retry' };
    }
    if (!isReconciledPreparedPersistenceOwnerCurrent(admission, owner)) {
        return persistenceFailure('Prepared audio persistence was superseded.');
    }
    if (requiresPromotionReconciliation(owner)) {
        if (hasPendingPreparedPromotionSettlements(state, id)) {
            return { kind: 'wait-for-promotions' };
        }
        return persistenceFailure('Prepared audio ownership requires reconciliation.');
    }
    const reconciliationPublicationAuthority = state.host.capturePcmPublicationAuthority(id);
    const snapshot = await readPreparedRuntimeSnapshot(state, id, leaseId);
    if (!isMutationSequenceCurrent(state, id, sequenceWitness)) {
        return { kind: 'retry' };
    }
    if (!isReconciledPreparedPersistenceSnapshotCurrent(admission, snapshot)) {
        return persistenceFailure('Prepared audio persistence was superseded.');
    }
    admission.committedPersistenceRevision = owner.persistenceRevision ?? admission.committedPersistenceRevision;
    const currentOwner = state.runtimeOwnerById.get(id);
    const publishableSnapshot = reconciledPersistencePublicationTarget(state, admission, snapshot, currentOwner);
    if (publishableSnapshot !== undefined) {
        if (
            !publishReconciledPreparedPersistence(
                state,
                admission,
                publishableSnapshot,
                reconciliationPublicationAuthority
            )
        ) {
            return persistenceFailure('Prepared audio persistence was superseded.');
        }
    }
    return { kind: 'complete', result: { status: 'persisted', bufferId: id, leaseId } };
}

function isReconciledPreparedPersistenceOwnerCurrent(
    admission: PreparedPersistenceAdmission,
    owner: PreparedAudioBufferOwner | 'invalid' | null
): owner is PreparedAudioBufferOwner {
    if (owner === null || owner === 'invalid') {
        return false;
    }
    if (owner.leaseId !== admission.leaseId) {
        return false;
    }
    return owner.persistenceRevision === admission.committedPersistenceRevision;
}

function isReconciledPreparedPersistenceSnapshotCurrent(
    admission: PreparedPersistenceAdmission,
    snapshot: PreparedRuntimeSnapshot | undefined
): boolean {
    if (snapshot === undefined) {
        return true;
    }
    return snapshot.owner.persistenceRevision === admission.committedPersistenceRevision;
}

function reconciledPersistencePublicationTarget(
    state: PreparedAudioBufferLifecycleState,
    admission: PreparedPersistenceAdmission,
    snapshot: PreparedRuntimeSnapshot | undefined,
    currentOwner: RuntimeOwner | undefined
): PreparedRuntimeSnapshot | undefined {
    if (snapshot === undefined) {
        return undefined;
    }
    if (state.projectEpoch !== admission.admittedProjectEpoch) {
        return undefined;
    }
    if (hasProjectReservation(state, admission.id)) {
        return undefined;
    }
    if (state.projectReservationEpochById.get(admission.id) !== admission.admittedReservationEpoch) {
        return undefined;
    }
    if (
        currentOwner?.token === admission.admittedToken &&
        isRuntimeSlotAvailableForPersist(state, admission.id, admission.leaseId)
    ) {
        return snapshot;
    }
    if (currentOwner === undefined && !state.host.hasRuntime(admission.id)) {
        return snapshot;
    }
    return undefined;
}

function publishReconciledPreparedPersistence(
    state: PreparedAudioBufferLifecycleState,
    admission: PreparedPersistenceAdmission,
    snapshot: PreparedRuntimeSnapshot,
    publicationAuthority: PreparedPcmPublicationAuthority
): boolean {
    return publishPreparedRuntime(state, {
        authority: publicationAuthority,
        id: admission.id,
        leaseId: admission.leaseId,
        status: snapshot.owner.status,
        buffer: snapshot.buffer,
        lastAccessed: snapshot.lastAccessed,
        persistenceRevision: snapshot.owner.persistenceRevision ?? admission.committedPersistenceRevision,
        origin: 'commit',
    });
}

function persistenceFailure(reason: string): PreparedPersistenceReconciliationResult {
    return { kind: 'complete', result: { status: 'failed', reason } };
}

function hasPendingPreparedPromotionSettlements(state: PreparedAudioBufferLifecycleState, id: string): boolean {
    const active = state.activePromotionSettlementsById.get(id);
    return active !== undefined && active.size > 0;
}

function handlePreparedPersistenceFailure(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    progress: PreparedPersistenceProgress,
    error: unknown
): PreparedPersistenceFailure {
    if (error instanceof PreparedAudioStoragePhaseUnavailableError) {
        throw error.cause;
    }
    if (
        progress.admittedProjectEpoch !== undefined &&
        (hasProjectReservation(state, id) ||
            state.projectReservationEpochById.get(id) !== progress.admittedReservationEpoch)
    ) {
        return { status: 'failed', reason: 'Prepared audio buffer ID is reserved by the project.' };
    }
    return { status: 'failed', reason: failureReason(error) };
}

function finishPreparedPersistence(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    leaseId: string,
    progress: PreparedPersistenceProgress
): void {
    if (progress.admittedToken !== undefined) {
        restorePreparedPersistenceRuntimeOwner(state, id, leaseId, progress.admittedToken);
    }
    if (progress.attempt !== undefined) {
        state.persistenceAttempts.unregister(id, leaseId, progress.attempt);
    }
    if (progress.activePersistenceRevision !== undefined) {
        removeActivePersistenceRevision(state, id, leaseId, progress.activePersistenceRevision);
    }
    if (progress.generation !== undefined) {
        state.host.finishDurableMutation(id, progress.generation);
    }
    finishMutationSettlement(state, id, progress.mutationSettlement);
}

function restorePreparedPersistenceRuntimeOwner(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    leaseId: string,
    admittedToken: number
): void {
    const runtimeOwner = state.runtimeOwnerById.get(id);
    if (
        runtimeOwner?.kind === 'prepared' &&
        runtimeOwner.reservationLeaseId === leaseId &&
        runtimeOwner.token === admittedToken
    ) {
        state.runtimeOwnerById.set(id, {
            kind: 'prepared',
            leaseId: runtimeOwner.leaseId,
            persistenceRevision: runtimeOwner.persistenceRevision,
            status: runtimeOwner.status,
            token: runtimeOwner.token,
        });
        return;
    }
    if (
        runtimeOwner?.kind === 'reservation' &&
        runtimeOwner.leaseId === leaseId &&
        runtimeOwner.token === admittedToken
    ) {
        state.runtimeOwnerById.delete(id);
    }
}
