import {
    requiresPromotionReconciliation,
    type PreparedAudioBufferOwner,
    type PreparedSerializedAudioBuffer,
} from '../transformers/audioBufferPersistenceIdentity';

import { createPreparedAudioBufferPersistenceAttempts } from './preparedAudioBufferPersistenceAttempts';
import {
    abortPreparedTransaction,
    createPreparedAudioBufferTransactionLedger,
} from './preparedAudioBufferTransactions';

export type RuntimeOwner =
    | { kind: 'ordinary'; token: number }
    | { kind: 'reservation'; leaseId: string; token: number }
    | {
          kind: 'prepared';
          leaseId: string;
          persistenceRevision?: string;
          reservationLeaseId?: string;
          status: 'project-owned' | 'temporary';
          token: number;
      };

export type TemporaryPublicationSnapshot = {
    leaseId: string;
    projectEpoch: number;
    token: number;
};

export type PromotionSettlement = {
    settled: Promise<void>;
    settle: () => void;
};

export type PreparedMutationSettlement = {
    sequence: number;
    settled: Promise<void>;
    settle: () => void;
};

export type RunPreparedAudioStoragePhase = <TResult>(operation: () => Promise<TResult>) => Promise<TResult>;

export type PreparedPcmInvalidationWitness =
    | { kind: 'preserve' }
    | { kind: 'read'; persistenceRevision: string | undefined }
    | { kind: 'committed'; persistenceRevision: string | undefined };

export type PreparedPcmPublicationAuthority = {
    acceptsRead: (persistenceRevision: string | undefined) => boolean;
    invalidate: (witness: PreparedPcmInvalidationWitness) => boolean;
    isCurrent: () => boolean;
    publishCommitted: (buffer: AudioBuffer, lastAccessed: number, persistenceRevision: string) => boolean;
    publishRead: (buffer: AudioBuffer, lastAccessed: number, persistenceRevision: string | undefined) => boolean;
};

export type PreparedAudioBufferLifecycleHost = {
    bufferStoreName: string;
    capturePcmPublicationAuthority: (id: string) => PreparedPcmPublicationAuthority;
    claimDurableMutation: (id: string) => number;
    createRuntimeBuffer: (data: PreparedSerializedAudioBuffer) => AudioBuffer;
    evictRuntime: (id: string) => void;
    finishDurableMutation: (id: string, generation: number) => void;
    hasPinnedReservation: (id: string) => boolean;
    hasRuntime: (id: string) => boolean;
    isDurableMutationCurrent: (id: string, generation: number) => boolean;
    isValidSerializedBuffer: (data: PreparedSerializedAudioBuffer | undefined) => data is PreparedSerializedAudioBuffer;
    metadataStoreName: string;
    openDatabase: () => Promise<IDBDatabase>;
    recoveryStoreName: string;
};

export type PromotionAdmission = {
    epoch: number;
    token: number | undefined;
};

export type PreparedRuntimePublication = {
    authority: PreparedPcmPublicationAuthority;
    id: string;
    leaseId: string;
    status: 'project-owned' | 'temporary';
    buffer: AudioBuffer;
    lastAccessed: number;
    persistenceRevision: string | undefined;
    origin: 'commit' | 'read';
};

export type PreparedAudioBufferLifecycleState = {
    host: PreparedAudioBufferLifecycleHost;
    nextReopenToken: number;
    nextRuntimeToken: number;
    projectEpoch: number;
    activeDiscardCountById: Map<string, number>;
    activeMutationSettlementsById: Map<string, Set<PreparedMutationSettlement>>;
    activePersistenceRevisionsById: Map<string, Map<string, Set<string>>>;
    activeReopenTokenById: Map<string, number>;
    activePromotionSettlementsById: Map<string, Set<PromotionSettlement>>;
    promotionSequenceById: Map<string, number>;
    projectCollectionProtectionCountById: Map<string, number>;
    provisionalProjectReservationCountById: Map<string, number>;
    promotionBlockingReservationCountById: Map<string, number>;
    runtimeOwnerById: Map<string, RuntimeOwner>;
    projectReservationEpochById: Map<string, number>;
    mutationSequenceById: Map<string, number>;
    transactions: ReturnType<typeof createPreparedAudioBufferTransactionLedger>;
    persistenceAttempts: ReturnType<typeof createPreparedAudioBufferPersistenceAttempts>;
};

export class PreparedAudioStoragePhaseUnavailableError extends Error {
    constructor(cause: unknown) {
        super(failureReason(cause), { cause });
        this.name = 'PreparedAudioStoragePhaseUnavailableError';
    }
}

export function createPreparedAudioBufferLifecycleState(
    host: PreparedAudioBufferLifecycleHost
): PreparedAudioBufferLifecycleState {
    const state: PreparedAudioBufferLifecycleState = {
        host,
        nextReopenToken: 0,
        nextRuntimeToken: 0,
        projectEpoch: 0,
        activeDiscardCountById: new Map<string, number>(),
        activeMutationSettlementsById: new Map<string, Set<PreparedMutationSettlement>>(),
        activePersistenceRevisionsById: new Map<string, Map<string, Set<string>>>(),
        activeReopenTokenById: new Map<string, number>(),
        activePromotionSettlementsById: new Map<string, Set<PromotionSettlement>>(),
        promotionSequenceById: new Map<string, number>(),
        projectCollectionProtectionCountById: new Map<string, number>(),
        provisionalProjectReservationCountById: new Map<string, number>(),
        promotionBlockingReservationCountById: new Map<string, number>(),
        runtimeOwnerById: new Map<string, RuntimeOwner>(),
        projectReservationEpochById: new Map<string, number>(),
        mutationSequenceById: new Map<string, number>(),
        transactions: createPreparedAudioBufferTransactionLedger(),
        persistenceAttempts: createPreparedAudioBufferPersistenceAttempts((id) =>
            clearProjectReservationEpochIfIdle(state, id)
        ),
    };
    return state;
}

export function failureReason(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export async function abortRejectedPreparedTransition(transaction: IDBTransaction): Promise<void> {
    try {
        await abortPreparedTransaction(transaction);
    } catch (error) {
        void error;
        // The abort is the intended terminal state for this rejected transition.
    }
}

export function clearProjectReservationEpochIfIdle(state: PreparedAudioBufferLifecycleState, id: string): void {
    if (
        !state.host.hasPinnedReservation(id) &&
        !state.provisionalProjectReservationCountById.has(id) &&
        !state.persistenceAttempts.hasActiveLeases(id) &&
        !state.activeDiscardCountById.has(id)
    ) {
        state.projectReservationEpochById.delete(id);
    }
}

export function nextToken(state: PreparedAudioBufferLifecycleState): number {
    return ++state.nextRuntimeToken;
}

export function recordActivePersistenceRevision(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    leaseId: string,
    persistenceRevision: string
): void {
    const revisionsByLease = state.activePersistenceRevisionsById.get(id) ?? new Map<string, Set<string>>();
    const revisions = revisionsByLease.get(leaseId) ?? new Set<string>();
    revisions.add(persistenceRevision);
    revisionsByLease.set(leaseId, revisions);
    state.activePersistenceRevisionsById.set(id, revisionsByLease);
}

export function removeActivePersistenceRevision(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    leaseId: string,
    persistenceRevision: string
): void {
    const revisionsByLease = state.activePersistenceRevisionsById.get(id);
    const revisions = revisionsByLease?.get(leaseId);
    revisions?.delete(persistenceRevision);
    if (revisions?.size === 0) {
        revisionsByLease?.delete(leaseId);
    }
    if (revisionsByLease?.size === 0) {
        state.activePersistenceRevisionsById.delete(id);
    }
}

export function captureActivePersistenceRevisions(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    leaseId: string
): ReadonlySet<string> {
    return new Set(state.activePersistenceRevisionsById.get(id)?.get(leaseId));
}

export function invalidateReopen(state: PreparedAudioBufferLifecycleState, id: string): void {
    state.activeReopenTokenById.delete(id);
}

export function beginMutationSettlement(
    state: PreparedAudioBufferLifecycleState,
    id: string
): PreparedMutationSettlement {
    const sequence = (state.mutationSequenceById.get(id) ?? 0) + 1;
    state.mutationSequenceById.set(id, sequence);
    const { promise: settled, resolve } = Promise.withResolvers<void>();
    function settle(): void {
        resolve();
    }
    const settlement = { sequence, settled, settle };
    const active = state.activeMutationSettlementsById.get(id) ?? new Set<PreparedMutationSettlement>();
    active.add(settlement);
    state.activeMutationSettlementsById.set(id, active);
    return settlement;
}

export function finishMutationSettlement(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    settlement: PreparedMutationSettlement | undefined
): void {
    if (!settlement) {
        return;
    }
    settlement.settle();
    const active = state.activeMutationSettlementsById.get(id);
    active?.delete(settlement);
    if (active?.size === 0) {
        state.activeMutationSettlementsById.delete(id);
    }
}

export async function waitForLaterMutationSettlements(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    sequence: number
): Promise<void> {
    for (;;) {
        const active = state.activeMutationSettlementsById.get(id);
        if (active === undefined) {
            return;
        }
        const later = Array.from(active).filter((settlement) => settlement.sequence > sequence);
        if (later.length === 0) {
            return;
        }
        await Promise.all(later.map((settlement) => settlement.settled));
    }
}

export function captureMutationSequence(state: PreparedAudioBufferLifecycleState, id: string): number {
    return state.mutationSequenceById.get(id) ?? 0;
}

export function isMutationSequenceCurrent(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    sequence: number
): boolean {
    return (state.mutationSequenceById.get(id) ?? 0) === sequence;
}

export function beginPromotionSettlement(state: PreparedAudioBufferLifecycleState, id: string): PromotionSettlement {
    state.promotionSequenceById.set(id, (state.promotionSequenceById.get(id) ?? 0) + 1);
    const { promise: settled, resolve } = Promise.withResolvers<void>();
    function settle(): void {
        resolve();
    }
    const promotion = { settled, settle };
    const active = state.activePromotionSettlementsById.get(id) ?? new Set<PromotionSettlement>();
    active.add(promotion);
    state.activePromotionSettlementsById.set(id, active);
    return promotion;
}

export function finishPromotionSettlement(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    promotion: PromotionSettlement | undefined
): void {
    if (!promotion) {
        return;
    }
    promotion.settle();
    const active = state.activePromotionSettlementsById.get(id);
    active?.delete(promotion);
    if (active?.size === 0) {
        state.activePromotionSettlementsById.delete(id);
    }
}

export async function waitForPromotionSettlements(state: PreparedAudioBufferLifecycleState, id: string): Promise<void> {
    for (;;) {
        const active = state.activePromotionSettlementsById.get(id);
        if (!active || active.size === 0) {
            return;
        }
        await Promise.all(Array.from(active, (promotion) => promotion.settled));
    }
}

export function beginDiscardAttempt(state: PreparedAudioBufferLifecycleState, id: string): void {
    state.activeDiscardCountById.set(id, (state.activeDiscardCountById.get(id) ?? 0) + 1);
}

export function finishDiscardAttempt(state: PreparedAudioBufferLifecycleState, id: string): void {
    const remaining = (state.activeDiscardCountById.get(id) ?? 1) - 1;
    if (remaining > 0) {
        state.activeDiscardCountById.set(id, remaining);
        return;
    }
    state.activeDiscardCountById.delete(id);
    clearProjectReservationEpochIfIdle(state, id);
}

export function recordOrdinaryRuntimeMutation(state: PreparedAudioBufferLifecycleState, id: string): void {
    invalidateReopen(state, id);
    state.runtimeOwnerById.set(id, { kind: 'ordinary', token: nextToken(state) });
    state.transactions.abort(id, 'promotion');
}

export function recordRuntimeVacated(state: PreparedAudioBufferLifecycleState, id: string): void {
    invalidateReopen(state, id);
    state.runtimeOwnerById.delete(id);
    nextToken(state);
    state.transactions.abort(id, 'promotion');
}

export function beginProjectTransition(
    state: PreparedAudioBufferLifecycleState,
    retainedIds?: ReadonlySet<string>
): void {
    state.projectEpoch++;
    state.activeReopenTokenById.clear();
    state.transactions.abortAll('discard');
    state.transactions.abortAll('promotion');
    state.transactions.abortAll('reclamation');
    state.transactions.abortAll('recovery-cleanup');
    state.transactions.abortAll('reconciliation');
    for (const [id, owner] of state.runtimeOwnerById) {
        if (owner.kind === 'reservation') {
            state.runtimeOwnerById.delete(id);
            continue;
        }
        if (owner.kind === 'prepared' && owner.status === 'temporary') {
            state.runtimeOwnerById.delete(id);
            state.host.evictRuntime(id);
            continue;
        }
        if (!retainedIds?.has(id)) {
            state.runtimeOwnerById.delete(id);
        }
    }
}

export function hasProjectReservation(state: PreparedAudioBufferLifecycleState, id: string): boolean {
    return state.host.hasPinnedReservation(id) || state.provisionalProjectReservationCountById.has(id);
}

export function hasProjectCollectionReservation(state: PreparedAudioBufferLifecycleState, id: string): boolean {
    return hasProjectReservation(state, id) || state.projectCollectionProtectionCountById.has(id);
}

export function hasPromotionBlockingProjectReservation(state: PreparedAudioBufferLifecycleState, id: string): boolean {
    return state.promotionBlockingReservationCountById.has(id);
}

export function isRuntimeSlotAvailable(state: PreparedAudioBufferLifecycleState, id: string, leaseId: string): boolean {
    const owner = state.runtimeOwnerById.get(id);
    if (!state.host.hasRuntime(id)) {
        return owner === undefined || (owner.kind === 'reservation' && owner.leaseId === leaseId);
    }
    return (
        owner?.kind === 'prepared' &&
        owner.leaseId === leaseId &&
        (owner.reservationLeaseId === undefined || owner.reservationLeaseId === leaseId)
    );
}

export function isRuntimeSlotAvailableForPersist(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    leaseId: string
): boolean {
    if (isRuntimeSlotAvailable(state, id, leaseId)) {
        return true;
    }
    const owner = state.runtimeOwnerById.get(id);
    if (
        !state.host.hasRuntime(id) &&
        owner?.kind === 'reservation' &&
        state.persistenceAttempts.isLeaseActive(id, owner.leaseId)
    ) {
        return true;
    }
    return (
        owner?.kind === 'prepared' &&
        owner.status === 'temporary' &&
        (owner.reservationLeaseId === leaseId || state.persistenceAttempts.isLeaseActive(id, owner.leaseId))
    );
}

export function isPromotionCurrent(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    leaseId: string,
    admission: PromotionAdmission
): boolean {
    return (
        state.projectEpoch === admission.epoch &&
        state.runtimeOwnerById.get(id)?.token === admission.token &&
        isRuntimeSlotAvailable(state, id, leaseId)
    );
}

export function isDiscardSuperseded(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    admittedEpoch: number,
    admittedReservationEpoch?: number
): boolean {
    return (
        state.projectEpoch !== admittedEpoch ||
        hasProjectReservation(state, id) ||
        state.projectReservationEpochById.get(id) !== admittedReservationEpoch
    );
}

export function publishPreparedRuntime(
    state: PreparedAudioBufferLifecycleState,
    publication: PreparedRuntimePublication
): boolean {
    const { authority, id, leaseId, status, buffer, lastAccessed, persistenceRevision, origin } = publication;
    let published: boolean;
    if (origin === 'commit') {
        if (persistenceRevision === undefined) {
            return false;
        }
        published = authority.publishCommitted(buffer, lastAccessed, persistenceRevision);
    } else {
        published = authority.publishRead(buffer, lastAccessed, persistenceRevision);
    }
    if (!published) {
        return false;
    }
    invalidateReopen(state, id);
    state.runtimeOwnerById.set(id, { kind: 'prepared', leaseId, persistenceRevision, status, token: nextToken(state) });
    return true;
}

export function evictPreparedRuntimeIfOwned(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    leaseId: string,
    admittedToken?: number
): void {
    const owner = state.runtimeOwnerById.get(id);
    if (
        owner?.kind !== 'prepared' ||
        owner.leaseId !== leaseId ||
        owner.status !== 'temporary' ||
        (admittedToken !== undefined && owner.token !== admittedToken)
    ) {
        return;
    }
    invalidateReopen(state, id);
    state.runtimeOwnerById.delete(id);
    nextToken(state);
    state.host.evictRuntime(id);
}

export function captureTemporaryPublications(
    state: PreparedAudioBufferLifecycleState,
    ids?: readonly string[]
): Map<string, TemporaryPublicationSnapshot> {
    const captures = new Map<string, TemporaryPublicationSnapshot>();
    for (const [id, owner] of state.runtimeOwnerById) {
        if (owner.kind === 'prepared' && owner.status === 'temporary' && (ids === undefined || ids.includes(id))) {
            captures.set(id, { leaseId: owner.leaseId, projectEpoch: state.projectEpoch, token: owner.token });
        }
    }
    return captures;
}

export function evictCapturedTemporaryPublication(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    capture: TemporaryPublicationSnapshot
): boolean {
    const owner = state.runtimeOwnerById.get(id);
    if (
        state.projectEpoch !== capture.projectEpoch ||
        owner?.kind !== 'prepared' ||
        owner.status !== 'temporary' ||
        owner.leaseId !== capture.leaseId ||
        owner.token !== capture.token
    ) {
        return false;
    }
    evictPreparedRuntimeIfOwned(state, id, capture.leaseId);
    return true;
}

export function shouldSuppressNonLeaseRead(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    durableOwner: PreparedAudioBufferOwner | null | 'invalid'
): boolean {
    if (durableOwner === 'invalid') {
        return true;
    }
    if (state.host.hasRuntime(id)) {
        const decision = nonLeaseRuntimeReadDecision(state.runtimeOwnerById.get(id));
        if (decision !== undefined) {
            return decision;
        }
    }
    return suppressesDurableNonLeaseRead(durableOwner);
}

function nonLeaseRuntimeReadDecision(runtimeOwner: RuntimeOwner | undefined): boolean | undefined {
    if (runtimeOwner?.kind === 'ordinary') {
        return false;
    }
    if (runtimeOwner?.kind === 'prepared') {
        return runtimeOwner.status === 'temporary';
    }
    return undefined;
}

function suppressesDurableNonLeaseRead(durableOwner: PreparedAudioBufferOwner | null): boolean {
    if (durableOwner?.status === 'temporary') {
        return true;
    }
    return durableOwner !== null && requiresPromotionReconciliation(durableOwner);
}
