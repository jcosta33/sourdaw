import {
    readPreparedOwner,
    requiresPromotionReconciliation,
    type PreparedAudioBufferMetadata,
    type PreparedAudioBufferOwner,
    type PreparedSerializedAudioBuffer,
} from '../transformers/audioBufferPersistenceIdentity';

import { finalizePromotionIfExact } from './preparedAudioBufferLifecyclePromotion';
import {
    deletePreparedRecoveryIfExact,
    restorePreparedRecoveryIfExact,
    stagePreparedRecovery,
} from './preparedAudioBufferLifecycleRecovery';
import {
    abortRejectedPreparedTransition,
    evictPreparedRuntimeIfOwned,
    failureReason,
    isDiscardSuperseded,
    isPromotionCurrent,
    isRuntimeSlotAvailable,
    nextToken,
    publishPreparedRuntime,
    type PreparedAudioBufferLifecycleState,
    type PreparedMutationSettlement,
    type PreparedPcmInvalidationWitness,
    type PreparedPcmPublicationAuthority,
    type PromotionSettlement,
    type RunPreparedAudioStoragePhase,
    type RuntimeOwner,
} from './preparedAudioBufferLifecycleState';
import { isValidPreparedAudioBufferPair, promotedOwner, temporaryOwner } from './preparedAudioBufferOwnership';
import {
    abortPreparedTransaction,
    awaitPreparedRequest,
    awaitPreparedTransaction,
    type PreparedTransaction,
} from './preparedAudioBufferTransactions';

export type ReleasePreparedAudioBufferInput = {
    disposition: 'discard' | 'project-owned';
    id: string;
    leaseId: string;
};

export type PreparedReleaseProgress = {
    runStoragePhase: RunPreparedAudioStoragePhase;
    admittedProjectEpoch?: number;
    admittedReservationEpoch?: number;
    admittedPreparedRuntimeOwner?: Extract<RuntimeOwner, { kind: 'prepared' }>;
    admittedRuntimeToken?: number;
    admittedPersistenceRevisions: ReadonlySet<string>;
    generation?: number;
    mutationSettlement?: PreparedMutationSettlement;
    promotionRevision?: string;
    recoveryRevision?: string;
    promotionSettlement?: PromotionSettlement;
    discardCommitted: boolean;
    discardedPersistenceRevision?: string;
    discardRecoveryAttempted: boolean;
    promotionCommitted: boolean;
    trackedTransaction?: PreparedTransaction;
};

export type PreparedReleaseResult =
    | { status: 'failed'; reason: string }
    | { status: 'missing' }
    | { status: 'mismatched' }
    | { status: 'already-settled'; disposition: 'project-owned' }
    | { status: 'released'; disposition: 'project-owned' | 'discarded' };

export type PreparedReleasePrimaryResult = PreparedReleaseResult | { kind: 'reconcile' };

export type PreparedReleaseOperation = {
    state: PreparedAudioBufferLifecycleState;
    disposition: 'discard' | 'project-owned';
    id: string;
    leaseId: string;
    admittedProjectEpoch: number;
    admittedReservationEpoch: number | undefined;
    admittedPreparedRuntimeOwner: Extract<RuntimeOwner, { kind: 'prepared' }> | undefined;
    admittedRuntimeToken: number | undefined;
    admittedPersistenceRevisions: ReadonlySet<string>;
    generation: number;
    mutationSettlement: PreparedMutationSettlement;
    promotionRevision: string;
    recoveryRevision: string;
    promotionSettlement: PromotionSettlement | undefined;
    publicationAuthority: PreparedPcmPublicationAuthority;
    progress: PreparedReleaseProgress;
};

export type PreparedReleaseStart =
    { kind: 'failed'; result: PreparedReleaseResult } | { kind: 'admitted'; operation: PreparedReleaseOperation };

type PreparedReleasePrimaryContext = {
    transaction: IDBTransaction;
    bufferStore: IDBObjectStore;
    metadataStore: IDBObjectStore;
};

type PreparedReleaseTarget = {
    operation: PreparedReleaseOperation;
    context: PreparedReleasePrimaryContext;
    data: PreparedSerializedAudioBuffer;
    metadata: PreparedAudioBufferMetadata;
    owner: PreparedAudioBufferOwner;
    publicationOrigin: 'commit' | 'read';
    invalidationWitness: PreparedPcmInvalidationWitness;
};

type PreparedReleaseResolution =
    { kind: 'result'; result: PreparedReleasePrimaryResult } | { kind: 'target'; target: PreparedReleaseTarget };

export type PreparedReleaseReconciliationStep = 'retry' | 'deleted' | 'other';

export function releaseFailure(reason: string): PreparedReleaseResult {
    return { status: 'failed', reason };
}

function releaseResolution(result: PreparedReleasePrimaryResult): PreparedReleaseResolution {
    return { kind: 'result', result };
}

function isDiscardPreparedReleaseSuperseded(operation: PreparedReleaseOperation): boolean {
    return (
        operation.disposition === 'discard' &&
        isDiscardSuperseded(
            operation.state,
            operation.id,
            operation.admittedProjectEpoch,
            operation.admittedReservationEpoch
        )
    );
}

function matchedPreparedReleaseOwner(
    owner: PreparedAudioBufferOwner | null,
    leaseId: string
): PreparedAudioBufferOwner | null {
    if (owner === null || owner.leaseId !== leaseId) {
        return null;
    }
    return owner;
}

function isProjectOwnedPreparedReleasePromotionSuperseded(operation: PreparedReleaseOperation): boolean {
    return operation.disposition === 'project-owned' && !isPreparedReleasePromotionCurrent(operation);
}

export async function writePreparedReleasePrimaryPhase(
    operation: PreparedReleaseOperation
): Promise<PreparedReleasePrimaryResult> {
    const context = await beginPreparedReleaseTransaction(operation);
    const { state, id, leaseId } = operation;
    const [data, metadata] = await Promise.all([
        awaitPreparedRequest(context.bufferStore.get(id) as IDBRequest<PreparedSerializedAudioBuffer | undefined>),
        awaitPreparedRequest(context.metadataStore.get(id) as IDBRequest<PreparedAudioBufferMetadata | undefined>),
    ]);
    if (isDiscardPreparedReleaseSuperseded(operation)) {
        await abortPreparedTransaction(context.transaction);
    }
    if (!data || !metadata) {
        await awaitPreparedTransaction(context.transaction);
        if (!data && !metadata) {
            evictPreparedRuntimeIfOwned(state, id, leaseId);
        }
        return { status: 'missing' };
    }
    const owner = readPreparedOwner(metadata);
    if (owner === 'invalid') {
        await awaitPreparedTransaction(context.transaction);
        return releaseFailure('Prepared audio ownership metadata is invalid.');
    }
    const matchedOwner = matchedPreparedReleaseOwner(owner, leaseId);
    if (matchedOwner === null) {
        await awaitPreparedTransaction(context.transaction);
        return { status: 'mismatched' };
    }
    if (!isValidPreparedAudioBufferPair(data, metadata)) {
        await awaitPreparedTransaction(context.transaction);
        return releaseFailure('Prepared audio PCM metadata is invalid.');
    }
    if (isProjectOwnedPreparedReleasePromotionSuperseded(operation)) {
        await abortPreparedTransaction(context.transaction);
        return releaseFailure('Prepared audio promotion was superseded.');
    }
    const resolution = await resolvePreparedReleaseTarget(operation, context, {
        data,
        metadata,
        owner: matchedOwner,
    });
    if (resolution.kind === 'result') {
        return resolution.result;
    }
    return await completePreparedReleaseTarget(resolution.target);
}

async function beginPreparedReleaseTransaction(
    operation: PreparedReleaseOperation
): Promise<PreparedReleasePrimaryContext> {
    const { state, disposition, id } = operation;
    const database = await state.host.openDatabase();
    let storeNames: string[];
    if (disposition === 'discard') {
        storeNames = [state.host.bufferStoreName, state.host.metadataStoreName, state.host.recoveryStoreName];
    } else {
        storeNames = [state.host.bufferStoreName, state.host.metadataStoreName];
    }
    const transaction = database.transaction(storeNames, 'readwrite');
    if (disposition === 'project-owned') {
        operation.progress.trackedTransaction = state.transactions.track(id, 'promotion', transaction);
    } else {
        operation.progress.trackedTransaction = state.transactions.track(id, 'discard', transaction);
    }
    return {
        transaction,
        bufferStore: transaction.objectStore(state.host.bufferStoreName),
        metadataStore: transaction.objectStore(state.host.metadataStoreName),
    };
}

function acceptsCommittedPreparedReleasePersistence(
    operation: PreparedReleaseOperation,
    owner: PreparedAudioBufferOwner
): boolean {
    if (owner.persistenceRevision === undefined) {
        return false;
    }
    if (!operation.admittedPersistenceRevisions.has(owner.persistenceRevision)) {
        return false;
    }
    return operation.publicationAuthority.isCurrent();
}

function isAdmittedPreparedRuntimeOwnerCurrent(
    operation: PreparedReleaseOperation,
    owner: PreparedAudioBufferOwner
): boolean {
    if (operation.admittedPreparedRuntimeOwner === undefined) {
        return true;
    }
    return operation.admittedPreparedRuntimeOwner.persistenceRevision === owner.persistenceRevision;
}

async function resolvePreparedReleaseTarget(
    operation: PreparedReleaseOperation,
    context: PreparedReleasePrimaryContext,
    row: {
        data: PreparedSerializedAudioBuffer;
        metadata: PreparedAudioBufferMetadata;
        owner: PreparedAudioBufferOwner;
    }
): Promise<PreparedReleaseResolution> {
    const { state, id, publicationAuthority, generation } = operation;
    const { metadataStore, transaction } = context;
    const { data, metadata } = row;
    let owner = row.owner;
    const acceptsCommittedPersistence = acceptsCommittedPreparedReleasePersistence(operation, owner);
    if (!acceptsCommittedPersistence && !publicationAuthority.acceptsRead(owner.persistenceRevision)) {
        await awaitPreparedTransaction(transaction);
        return releaseResolution({ status: 'mismatched' });
    }
    let publicationOrigin: 'commit' | 'read';
    let invalidationWitness: PreparedPcmInvalidationWitness;
    if (acceptsCommittedPersistence) {
        publicationOrigin = 'commit';
        invalidationWitness = { kind: 'committed', persistenceRevision: owner.persistenceRevision };
    } else {
        publicationOrigin = 'read';
        invalidationWitness = { kind: 'read', persistenceRevision: owner.persistenceRevision };
    }
    if (!isAdmittedPreparedRuntimeOwnerCurrent(operation, owner)) {
        await awaitPreparedTransaction(transaction);
        return releaseResolution({ status: 'mismatched' });
    }
    if (!state.host.isDurableMutationCurrent(id, generation)) {
        await abortPreparedTransaction(transaction);
        return releaseResolution({ kind: 'reconcile' });
    }
    if (requiresPromotionReconciliation(owner)) {
        owner = temporaryOwner(owner);
        metadataStore.put(
            {
                ...metadata,
                preparedOwner: owner,
            } satisfies PreparedAudioBufferMetadata,
            id
        );
    }
    if (owner.status === 'temporary') {
        const runtimeOwner = state.runtimeOwnerById.get(id);
        if (runtimeOwner?.kind === 'ordinary') {
            await awaitPreparedTransaction(transaction);
            return releaseResolution({ status: 'mismatched' });
        }
    }
    return {
        kind: 'target',
        target: {
            operation,
            context,
            data,
            metadata,
            owner,
            publicationOrigin,
            invalidationWitness,
        },
    };
}

async function completePreparedReleaseTarget(target: PreparedReleaseTarget): Promise<PreparedReleasePrimaryResult> {
    if (target.owner.status === 'project-owned') {
        return await completeAlreadyProjectOwnedRelease(target);
    }
    if (target.operation.disposition === 'project-owned') {
        return await promotePreparedRelease(target);
    }
    return await discardPreparedRelease(target);
}

function isPreparedReleasePromotionCurrent(operation: PreparedReleaseOperation): boolean {
    return isPromotionCurrent(operation.state, operation.id, operation.leaseId, {
        epoch: operation.admittedProjectEpoch,
        token: operation.admittedRuntimeToken,
    });
}

async function completeAlreadyProjectOwnedRelease(
    target: PreparedReleaseTarget
): Promise<PreparedReleasePrimaryResult> {
    const { operation, context, data, metadata, owner, publicationOrigin } = target;
    const { state, disposition, id, leaseId, publicationAuthority } = operation;
    await awaitPreparedTransaction(context.transaction);
    if (disposition === 'project-owned' && !isPreparedReleasePromotionCurrent(operation)) {
        return releaseFailure('Prepared audio promotion was superseded.');
    }
    if (disposition === 'project-owned' && state.runtimeOwnerById.get(id) === undefined && !state.host.hasRuntime(id)) {
        if (
            !publishPreparedRuntime(state, {
                authority: publicationAuthority,
                id,
                leaseId,
                status: 'project-owned',
                buffer: state.host.createRuntimeBuffer(data),
                lastAccessed: metadata.lastAccessed,
                persistenceRevision: owner.persistenceRevision,
                origin: publicationOrigin,
            })
        ) {
            return releaseFailure('Prepared audio promotion was superseded.');
        }
    }
    return { status: 'already-settled', disposition: 'project-owned' };
}

async function promotePreparedRelease(target: PreparedReleaseTarget): Promise<PreparedReleasePrimaryResult> {
    const { operation, context, data, metadata, owner } = target;
    const { state, id, leaseId, promotionRevision, progress } = operation;
    const { transaction, metadataStore } = context;
    if (!isRuntimeSlotAvailable(state, id, leaseId)) {
        await abortPreparedTransaction(transaction);
    }
    const admittedRuntimeOwner = state.runtimeOwnerById.get(id);
    let reconstructedBuffer: AudioBuffer | undefined;
    if (admittedRuntimeOwner === undefined && !state.host.hasRuntime(id)) {
        reconstructedBuffer = state.host.createRuntimeBuffer(data);
    }
    metadataStore.put(
        {
            ...metadata,
            preparedOwner: promotedOwner(owner, promotionRevision),
        } satisfies PreparedAudioBufferMetadata,
        id
    );
    await awaitPreparedTransaction(transaction);
    progress.promotionCommitted = true;
    if (!isPreparedReleasePromotionCurrent(operation)) {
        return { kind: 'reconcile' };
    }
    const finalized = await finalizePromotionIfExact(state, id, leaseId, promotionRevision);
    if (!finalized) {
        return releaseFailure('Prepared audio promotion could not be finalized.');
    }
    const completionFailure = completePromotedPreparedRuntime(operation, target, reconstructedBuffer);
    if (completionFailure !== undefined) {
        return completionFailure;
    }
    return { status: 'released', disposition: 'project-owned' };
}

function completePromotedPreparedRuntime(
    operation: PreparedReleaseOperation,
    target: PreparedReleaseTarget,
    reconstructedBuffer: AudioBuffer | undefined
): PreparedReleasePrimaryResult | undefined {
    if (!isPreparedReleasePromotionCurrent(operation)) {
        return undefined;
    }
    const { state, id, leaseId, publicationAuthority } = operation;
    const { metadata, owner, publicationOrigin } = target;
    const runtimeOwner = state.runtimeOwnerById.get(id);
    if (runtimeOwner?.kind === 'prepared' && runtimeOwner.leaseId === leaseId) {
        state.runtimeOwnerById.set(id, {
            kind: 'prepared',
            leaseId,
            persistenceRevision: owner.persistenceRevision,
            status: 'project-owned',
            token: nextToken(state),
        });
        return undefined;
    }
    if (runtimeOwner !== undefined) {
        return undefined;
    }
    if (reconstructedBuffer === undefined || state.host.hasRuntime(id)) {
        return undefined;
    }
    if (
        !publishPreparedRuntime(state, {
            authority: publicationAuthority,
            id,
            leaseId,
            status: 'project-owned',
            buffer: reconstructedBuffer,
            lastAccessed: metadata.lastAccessed,
            persistenceRevision: owner.persistenceRevision,
            origin: publicationOrigin,
        })
    ) {
        return releaseFailure('Prepared audio promotion was superseded.');
    }
    return undefined;
}

async function discardPreparedRelease(target: PreparedReleaseTarget): Promise<PreparedReleasePrimaryResult> {
    const { operation, context, data, metadata, owner, invalidationWitness } = target;
    const {
        state,
        id,
        admittedProjectEpoch,
        admittedReservationEpoch,
        generation,
        recoveryRevision,
        publicationAuthority,
        progress,
    } = operation;
    const { transaction, bufferStore, metadataStore } = context;
    if (
        isDiscardSuperseded(state, id, admittedProjectEpoch, admittedReservationEpoch) ||
        !state.host.isDurableMutationCurrent(id, generation) ||
        !publicationAuthority.invalidate(invalidationWitness)
    ) {
        await abortRejectedPreparedTransition(transaction);
        return releaseFailure('Prepared audio discard was superseded.');
    }
    const discardedPersistenceRevision = owner.persistenceRevision ?? crypto.randomUUID();
    progress.discardedPersistenceRevision = discardedPersistenceRevision;
    let recoveryMetadata: PreparedAudioBufferMetadata;
    if (owner.persistenceRevision === undefined) {
        recoveryMetadata = {
            ...metadata,
            preparedOwner: { ...owner, persistenceRevision: discardedPersistenceRevision },
        };
    } else {
        recoveryMetadata = metadata;
    }
    stagePreparedRecovery({
        recoveryStore: transaction.objectStore(state.host.recoveryStoreName),
        id,
        revision: recoveryRevision,
        operation: 'discard',
        data,
        metadata: recoveryMetadata,
    });
    bufferStore.delete(id);
    metadataStore.delete(id);
    await awaitPreparedTransaction(transaction);
    progress.discardCommitted = true;
    if (!state.host.isDurableMutationCurrent(id, generation)) {
        return { kind: 'reconcile' };
    }
    return await settleDiscardedPreparedRelease(operation, discardedPersistenceRevision);
}

async function settleDiscardedPreparedRelease(
    operation: PreparedReleaseOperation,
    discardedPersistenceRevision: string
): Promise<PreparedReleasePrimaryResult> {
    const {
        state,
        id,
        leaseId,
        admittedProjectEpoch,
        admittedReservationEpoch,
        recoveryRevision,
        admittedRuntimeToken,
        progress,
    } = operation;
    if (isDiscardSuperseded(state, id, admittedProjectEpoch, admittedReservationEpoch)) {
        progress.discardRecoveryAttempted = true;
        try {
            await restorePreparedRecoveryIfExact(state, id, recoveryRevision);
        } catch (reconciliationError) {
            return releaseFailure(failureReason(reconciliationError));
        }
        return releaseFailure('Prepared audio buffer ID is reserved by the project.');
    }
    const recoveryCleanup = await deletePreparedRecoveryIfExact(
        state,
        id,
        recoveryRevision,
        discardedPersistenceRevision
    );
    if (
        recoveryCleanup !== 'deleted' &&
        isDiscardSuperseded(state, id, admittedProjectEpoch, admittedReservationEpoch)
    ) {
        await restorePreparedRecoveryIfExact(state, id, recoveryRevision);
        return releaseFailure('Prepared audio buffer ID is reserved by the project.');
    }
    if (recoveryCleanup === 'superseded') {
        return releaseFailure('Prepared audio discard was superseded.');
    }
    if (recoveryCleanup !== 'deleted') {
        return releaseFailure('Prepared audio discard recovery cleanup failed.');
    }
    evictPreparedRuntimeIfOwned(state, id, leaseId, admittedRuntimeToken);
    return { status: 'released', disposition: 'discarded' };
}
