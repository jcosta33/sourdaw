import {
    readPreparedOwner,
    requiresPromotionReconciliation,
    type PreparedAudioBufferMetadata,
    type PreparedAudioBufferOwner,
    type PreparedSerializedAudioBuffer,
} from '../transformers/audioBufferPersistenceIdentity';

import {
    PreparedAudioStoragePhaseUnavailableError,
    failureReason,
    hasProjectReservation,
    isRuntimeSlotAvailable,
    publishPreparedRuntime,
    type PreparedAudioBufferLifecycleState,
    type PreparedPcmPublicationAuthority,
    type RunPreparedAudioStoragePhase,
} from './preparedAudioBufferLifecycleState';
import { finalizedOwner, preparedIdentityFailure, temporaryOwner } from './preparedAudioBufferOwnership';
import {
    awaitPreparedRequest,
    awaitPreparedTransaction,
    type PreparedTransaction,
} from './preparedAudioBufferTransactions';

export type ReopenPreparedAudioBufferInput = {
    context: Pick<BaseAudioContext, 'createBuffer'>;
    id: string;
    leaseId: string;
};

export async function rollbackPromotionIfExact(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    leaseId: string,
    promotionRevision: string
): Promise<boolean> {
    const database = await state.host.openDatabase();
    const transaction = database.transaction(state.host.metadataStoreName, 'readwrite');
    const tracked = state.transactions.track(id, 'reconciliation', transaction);
    let rolledBack = false;
    try {
        const metadataStore = transaction.objectStore(state.host.metadataStoreName);
        const metadata = await awaitPreparedRequest(
            metadataStore.get(id) as IDBRequest<PreparedAudioBufferMetadata | undefined>
        );
        const owner = readPreparedOwner(metadata);
        if (
            metadata !== undefined &&
            owner !== 'invalid' &&
            owner?.status === 'project-owned' &&
            owner.leaseId === leaseId &&
            owner.promotionRevision === promotionRevision
        ) {
            metadataStore.put(
                {
                    ...metadata,
                    preparedOwner: temporaryOwner(owner),
                } satisfies PreparedAudioBufferMetadata,
                id
            );
            rolledBack = true;
        }
        await awaitPreparedTransaction(transaction);
        return rolledBack;
    } finally {
        state.transactions.untrack(id, tracked);
    }
}

export async function finalizePromotionIfExact(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    leaseId: string,
    promotionRevision: string
): Promise<boolean> {
    const database = await state.host.openDatabase();
    const transaction = database.transaction(state.host.metadataStoreName, 'readwrite');
    const tracked = state.transactions.track(id, 'promotion', transaction);
    let finalized = false;
    try {
        const metadataStore = transaction.objectStore(state.host.metadataStoreName);
        const metadata = await awaitPreparedRequest(
            metadataStore.get(id) as IDBRequest<PreparedAudioBufferMetadata | undefined>
        );
        const owner = readPreparedOwner(metadata);
        if (
            metadata !== undefined &&
            owner !== 'invalid' &&
            owner?.status === 'project-owned' &&
            owner.leaseId === leaseId &&
            owner.promotionRevision === promotionRevision
        ) {
            metadataStore.put(
                {
                    ...metadata,
                    preparedOwner: finalizedOwner(owner),
                } satisfies PreparedAudioBufferMetadata,
                id
            );
            finalized = true;
        }
        await awaitPreparedTransaction(transaction);
        return finalized;
    } finally {
        state.transactions.untrack(id, tracked);
    }
}

type ReopenAdmission = {
    context: Pick<BaseAudioContext, 'createBuffer'>;
    id: string;
    leaseId: string;
    admittedProjectEpoch: number;
    admittedToken: number | undefined;
    reopenToken: number;
};

type ReopenResult =
    | { status: 'failed'; reason: string }
    | { status: 'missing' }
    | { status: 'mismatched' }
    | { status: 'reopened'; bufferId: string; ownership: 'project-owned' | 'temporary' };

type ReopenStoredRow = {
    data: PreparedSerializedAudioBuffer | undefined;
    metadata: PreparedAudioBufferMetadata | undefined;
};

type ReopenReadyTarget = {
    data: PreparedSerializedAudioBuffer;
    metadata: PreparedAudioBufferMetadata;
    owner: PreparedAudioBufferOwner;
};

type ReopenCheck = { kind: 'failed'; result: ReopenResult } | { kind: 'ready'; target: ReopenReadyTarget };

export async function reopen(
    state: PreparedAudioBufferLifecycleState,
    { context, id, leaseId }: ReopenPreparedAudioBufferInput,
    runStoragePhase: RunPreparedAudioStoragePhase
): Promise<ReopenResult> {
    let admittedProjectEpoch: number | undefined;
    let admittedToken: number | undefined;
    let reopenToken: number | undefined;
    try {
        const invalidIdentity = preparedIdentityFailure(id, leaseId);
        if (invalidIdentity) {
            return { status: 'failed', reason: invalidIdentity };
        }
        if (hasProjectReservation(state, id)) {
            return { status: 'failed', reason: 'Prepared audio buffer ID is reserved by the project.' };
        }
        if (!isRuntimeSlotAvailable(state, id, leaseId)) {
            return { status: 'failed', reason: 'Prepared audio buffer ID is already occupied.' };
        }

        state.transactions.abort(id, 'reclamation');
        const runtimeToken = state.runtimeOwnerById.get(id)?.token;
        const admittedEpoch = state.projectEpoch;
        const nextReopenToken = ++state.nextReopenToken;
        admittedToken = runtimeToken;
        admittedProjectEpoch = admittedEpoch;
        reopenToken = nextReopenToken;
        state.activeReopenTokenById.set(id, nextReopenToken);

        return await runStoragePhase(() =>
            reopenPreparedRuntimePhase(state, {
                context,
                id,
                leaseId,
                admittedProjectEpoch: admittedEpoch,
                admittedToken: runtimeToken,
                reopenToken: nextReopenToken,
            })
        );
    } catch (error) {
        if (error instanceof PreparedAudioStoragePhaseUnavailableError) {
            throw error.cause;
        }
        if (admittedProjectEpoch !== undefined) {
            const superseded = isReopenSuperseded(state, {
                id,
                admittedProjectEpoch,
                admittedToken,
                reopenToken,
            });
            if (superseded) {
                return { status: 'failed', reason: 'Prepared audio reopen was superseded.' };
            }
        }
        return { status: 'failed', reason: failureReason(error) };
    } finally {
        if (reopenToken !== undefined && state.activeReopenTokenById.get(id) === reopenToken) {
            state.activeReopenTokenById.delete(id);
        }
    }
}

async function reopenPreparedRuntimePhase(
    state: PreparedAudioBufferLifecycleState,
    admission: ReopenAdmission
): Promise<ReopenResult> {
    let trackedTransaction: PreparedTransaction | undefined;
    try {
        const publicationAuthority = state.host.capturePcmPublicationAuthority(admission.id);
        const database = await state.host.openDatabase();
        const transaction = database.transaction(
            [state.host.bufferStoreName, state.host.metadataStoreName],
            'readonly'
        );
        trackedTransaction = state.transactions.track(admission.id, 'reopen', transaction);
        const [data, metadata] = await Promise.all([
            awaitPreparedRequest(
                transaction.objectStore(state.host.bufferStoreName).get(admission.id) as IDBRequest<
                    PreparedSerializedAudioBuffer | undefined
                >
            ),
            awaitPreparedRequest(
                transaction.objectStore(state.host.metadataStoreName).get(admission.id) as IDBRequest<
                    PreparedAudioBufferMetadata | undefined
                >
            ),
        ]);
        await awaitPreparedTransaction(transaction);
        const check = await validateReopenTarget(state, admission, publicationAuthority, { data, metadata });
        if (check.kind === 'failed') {
            return check.result;
        }
        return publishReopenedPreparedRuntime(state, admission, publicationAuthority, check.target);
    } finally {
        state.transactions.untrack(admission.id, trackedTransaction);
    }
}

type ReopenSupersession = {
    id: string;
    admittedProjectEpoch: number;
    admittedToken: number | undefined;
    reopenToken: number | undefined;
};

function isReopenSuperseded(state: PreparedAudioBufferLifecycleState, admission: ReopenSupersession): boolean {
    return (
        state.projectEpoch !== admission.admittedProjectEpoch ||
        state.runtimeOwnerById.get(admission.id)?.token !== admission.admittedToken ||
        state.activeReopenTokenById.get(admission.id) !== admission.reopenToken
    );
}

function failedReopenCheck(reason: string): ReopenCheck {
    return { kind: 'failed', result: { status: 'failed', reason } };
}

async function validateReopenTarget(
    state: PreparedAudioBufferLifecycleState,
    admission: ReopenAdmission,
    publicationAuthority: PreparedPcmPublicationAuthority,
    stored: ReopenStoredRow
): Promise<ReopenCheck> {
    if (hasProjectReservation(state, admission.id)) {
        return failedReopenCheck('Prepared audio buffer ID is reserved by the project.');
    }
    if (isReopenSuperseded(state, admission)) {
        return failedReopenCheck('Prepared audio reopen was superseded.');
    }
    if (!stored.data || !stored.metadata) {
        return { kind: 'failed', result: { status: 'missing' } };
    }
    let owner = readPreparedOwner(stored.metadata);
    if (owner === 'invalid') {
        return failedReopenCheck('Prepared audio ownership metadata is invalid.');
    }
    if (!owner || owner.leaseId !== admission.leaseId) {
        return { kind: 'failed', result: { status: 'mismatched' } };
    }
    if (!publicationAuthority.acceptsRead(owner.persistenceRevision)) {
        return { kind: 'failed', result: { status: 'mismatched' } };
    }
    if (requiresPromotionReconciliation(owner)) {
        const reconciled = await rollbackPromotionIfExact(
            state,
            admission.id,
            admission.leaseId,
            owner.promotionRevision
        );
        if (!reconciled) {
            return failedReopenCheck('Prepared audio ownership reconciliation failed.');
        }
        owner = temporaryOwner(owner);
    }
    return { kind: 'ready', target: { data: stored.data, metadata: stored.metadata, owner } };
}

function publishReopenedPreparedRuntime(
    state: PreparedAudioBufferLifecycleState,
    admission: ReopenAdmission,
    publicationAuthority: PreparedPcmPublicationAuthority,
    target: ReopenReadyTarget
): ReopenResult {
    const { context, id, leaseId } = admission;
    const { data, metadata, owner } = target;
    if (!state.host.isValidSerializedBuffer(data)) {
        return { status: 'failed', reason: 'Prepared audio PCM is invalid.' };
    }
    if (!Number.isFinite(metadata.lastAccessed) || metadata.sizeInBytes !== data.sizeInBytes) {
        return { status: 'failed', reason: 'Prepared audio metadata does not match its PCM.' };
    }
    if (hasProjectReservation(state, id)) {
        return { status: 'failed', reason: 'Prepared audio buffer ID is reserved by the project.' };
    }
    if (!isRuntimeSlotAvailable(state, id, leaseId)) {
        return { status: 'failed', reason: 'Prepared audio buffer ID is already occupied.' };
    }
    if (isReopenSuperseded(state, admission)) {
        return { status: 'failed', reason: 'Prepared audio reopen was superseded.' };
    }
    const firstChannel = data.channelData[0];
    if (firstChannel === undefined) {
        return { status: 'failed', reason: 'Prepared audio PCM is invalid.' };
    }
    const buffer = context.createBuffer(data.numberOfChannels, firstChannel.length, data.sampleRate);
    for (const [channel, channelData] of data.channelData.entries()) {
        buffer.getChannelData(channel).set(channelData);
    }
    if (
        !publishPreparedRuntime(state, {
            authority: publicationAuthority,
            id,
            leaseId,
            status: owner.status,
            buffer,
            lastAccessed: metadata.lastAccessed,
            persistenceRevision: owner.persistenceRevision,
            origin: 'read',
        })
    ) {
        return { status: 'failed', reason: 'Prepared audio reopen was superseded.' };
    }
    return { status: 'reopened', bufferId: id, ownership: owner.status };
}
