import {
    readDurableAudioBufferRevision,
    readPreparedOwner,
    requiresPromotionReconciliation,
    type PreparedAudioBufferMetadata,
    type PreparedAudioBufferOwner,
    type PreparedSerializedAudioBuffer,
} from '../transformers/audioBufferPersistenceIdentity';

import {
    finalizedOwner,
    isValidPreparedAudioBufferPair,
    PREPARED_AUDIO_RECOVERY_MIGRATION_MARKER_KEY,
    preparedAudioRecoveryKey,
    preparedIdentityFailure,
    promotedOwner,
    readPreparedAudioRecoveryMetadata,
    readPreparedAudioRecoveryRecord,
    serializedBuffersEqual,
    temporaryOwner,
    type PreparedAudioBufferRecoveryMetadata,
    type PreparedAudioBufferRecoveryRecord,
} from './preparedAudioBufferOwnership';
import {
    createPreparedAudioBufferPersistenceAttempts,
    type PreparedPersistenceAttempt,
    type PreparedPersistenceWitness,
} from './preparedAudioBufferPersistenceAttempts';
import {
    abortPreparedTransaction,
    awaitPreparedRequest,
    awaitPreparedTransaction,
    createPreparedAudioBufferTransactionLedger,
    type PreparedTransaction,
} from './preparedAudioBufferTransactions';

type RuntimeOwner =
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

type TemporaryPublicationSnapshot = {
    leaseId: string;
    projectEpoch: number;
    token: number;
};

type PromotionSettlement = {
    settled: Promise<void>;
    settle: () => void;
};

type PreparedMutationSettlement = {
    sequence: number;
    settled: Promise<void>;
    settle: () => void;
};

type RunPreparedAudioStoragePhase = <TResult>(operation: () => Promise<TResult>) => Promise<TResult>;

export class PreparedAudioStoragePhaseUnavailableError extends Error {
    constructor(cause: unknown) {
        super(failureReason(cause), { cause });
        this.name = 'PreparedAudioStoragePhaseUnavailableError';
    }
}

type ProjectDurabilityWitness = {
    ids: readonly string[];
    persistence: PreparedPersistenceWitness;
    projectEpoch: number;
    promotionSequenceById: ReadonlyMap<string, number>;
    promotionSettlements: readonly Promise<void>[];
};

type ProjectDurabilityReservations = {
    isCurrent: () => boolean;
    release: () => void;
    strengthen: () => boolean;
};

type ProjectReservations = {
    isCurrent: () => boolean;
    promote: () => void;
    release: () => void;
};

type BeginProjectReservationsOptions = {
    blockPromotions?: boolean;
};

type PreparedRuntimeSnapshot = {
    buffer: AudioBuffer;
    lastAccessed: number;
    owner: PreparedAudioBufferOwner;
};

type PersistPreparedAudioBufferInput = {
    data: PreparedSerializedAudioBuffer;
    id: string;
    leaseId: string;
};

type ReopenPreparedAudioBufferInput = {
    context: Pick<BaseAudioContext, 'createBuffer'>;
    id: string;
    leaseId: string;
};

type ReleasePreparedAudioBufferInput = {
    disposition: 'discard' | 'project-owned';
    id: string;
    leaseId: string;
};

type ReclaimPreparedAudioBufferOrphansInput = {
    createdBeforeMs: number;
    liveLeaseIds: readonly string[];
};

type CollectPreparedAudioBufferRecoveriesInput = {
    maxSizeBytes?: number;
    staleBeforeMs?: number;
};

type PreparedPcmInvalidationWitness =
    | { kind: 'preserve' }
    | { kind: 'read'; persistenceRevision: string | undefined }
    | { kind: 'committed'; persistenceRevision: string | undefined };

type PreparedPcmPublicationAuthority = {
    acceptsRead: (persistenceRevision: string | undefined) => boolean;
    invalidate: (witness: PreparedPcmInvalidationWitness) => boolean;
    isCurrent: () => boolean;
    publishCommitted: (buffer: AudioBuffer, lastAccessed: number, persistenceRevision: string) => boolean;
    publishRead: (buffer: AudioBuffer, lastAccessed: number, persistenceRevision: string | undefined) => boolean;
};

type PreparedAudioBufferLifecycleHost = {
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

function failureReason(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

async function abortRejectedPreparedTransition(transaction: IDBTransaction): Promise<void> {
    try {
        await abortPreparedTransaction(transaction);
    } catch {
        // The abort is the intended terminal state for this rejected transition.
    }
}

function estimateStoredRecoveryBytes(value: unknown, visited = new WeakSet<object>()): number {
    if (value === null || value === undefined) {
        return 0;
    }
    if (typeof value === 'boolean') {
        return 1;
    }
    if (ArrayBuffer.isView(value)) {
        return Math.max(1, value.byteLength);
    }
    if (typeof value === 'number') {
        return 8;
    }
    if (typeof value === 'bigint') {
        return Math.max(8, value.toString().length * 2);
    }
    if (typeof value === 'string') {
        return value.length * 2;
    }
    if (typeof value !== 'object' || visited.has(value)) {
        return 0;
    }
    visited.add(value);
    const cloneTag = Object.prototype.toString.call(value);
    if (cloneTag === '[object ArrayBuffer]' || cloneTag === '[object SharedArrayBuffer]') {
        return Math.max(1, (value as ArrayBufferLike).byteLength);
    }
    if (cloneTag === '[object Blob]') {
        return Math.max(1, (value as Blob).size);
    }
    if (cloneTag === '[object Date]') {
        return 8;
    }
    if (cloneTag === '[object RegExp]') {
        const expression = value as RegExp;
        return Math.max(1, (expression.source.length + expression.flags.length) * 2);
    }
    if (cloneTag === '[object Map]') {
        let total = 1;
        for (const [key, entry] of value as Map<unknown, unknown>) {
            total += estimateStoredRecoveryBytes(key, visited) + estimateStoredRecoveryBytes(entry, visited);
        }
        return total;
    }
    if (cloneTag === '[object Set]') {
        let total = 1;
        for (const entry of value as Set<unknown>) {
            total += estimateStoredRecoveryBytes(entry, visited);
        }
        return total;
    }
    if (Array.isArray(value)) {
        const entries: unknown[] = value;
        return entries.reduce<number>((total, entry) => total + estimateStoredRecoveryBytes(entry, visited), 1);
    }
    return Object.entries(value).reduce(
        (total, [key, entry]) => total + key.length * 2 + estimateStoredRecoveryBytes(entry, visited),
        1
    );
}

/**
 * Owns the prepared-PCM state machine across IndexedDB and the synchronous
 * playback cache. The host exposes ordinary cache mechanics; only this
 * coordinator may classify a prepared row or publish, promote, discard, and
 * reclaim its lease.
 */
export function createPreparedAudioBufferLifecycle(host: PreparedAudioBufferLifecycleHost) {
    let nextReopenToken = 0;
    let nextRuntimeToken = 0;
    let projectEpoch = 0;
    const activeDiscardCountById = new Map<string, number>();
    const activeMutationSettlementsById = new Map<string, Set<PreparedMutationSettlement>>();
    const activePersistenceRevisionsById = new Map<string, Map<string, Set<string>>>();
    const activeReopenTokenById = new Map<string, number>();
    const activePromotionSettlementsById = new Map<string, Set<PromotionSettlement>>();
    const promotionSequenceById = new Map<string, number>();
    const projectCollectionProtectionCountById = new Map<string, number>();
    const provisionalProjectReservationCountById = new Map<string, number>();
    const promotionBlockingReservationCountById = new Map<string, number>();
    const runtimeOwnerById = new Map<string, RuntimeOwner>();
    const projectReservationEpochById = new Map<string, number>();
    const mutationSequenceById = new Map<string, number>();
    const transactions = createPreparedAudioBufferTransactionLedger();
    const persistenceAttempts = createPreparedAudioBufferPersistenceAttempts(clearProjectReservationEpochIfIdle);

    function clearProjectReservationEpochIfIdle(id: string): void {
        if (
            !host.hasPinnedReservation(id) &&
            !provisionalProjectReservationCountById.has(id) &&
            !persistenceAttempts.hasActiveLeases(id) &&
            !activeDiscardCountById.has(id)
        ) {
            projectReservationEpochById.delete(id);
        }
    }

    function nextToken(): number {
        return ++nextRuntimeToken;
    }

    function recordActivePersistenceRevision(id: string, leaseId: string, persistenceRevision: string): void {
        const revisionsByLease = activePersistenceRevisionsById.get(id) ?? new Map<string, Set<string>>();
        const revisions = revisionsByLease.get(leaseId) ?? new Set<string>();
        revisions.add(persistenceRevision);
        revisionsByLease.set(leaseId, revisions);
        activePersistenceRevisionsById.set(id, revisionsByLease);
    }

    function removeActivePersistenceRevision(id: string, leaseId: string, persistenceRevision: string): void {
        const revisionsByLease = activePersistenceRevisionsById.get(id);
        const revisions = revisionsByLease?.get(leaseId);
        revisions?.delete(persistenceRevision);
        if (revisions?.size === 0) {
            revisionsByLease?.delete(leaseId);
        }
        if (revisionsByLease?.size === 0) {
            activePersistenceRevisionsById.delete(id);
        }
    }

    function captureActivePersistenceRevisions(id: string, leaseId: string): ReadonlySet<string> {
        return new Set(activePersistenceRevisionsById.get(id)?.get(leaseId));
    }

    function invalidateReopen(id: string): void {
        activeReopenTokenById.delete(id);
    }

    function beginMutationSettlement(id: string): PreparedMutationSettlement {
        const sequence = (mutationSequenceById.get(id) ?? 0) + 1;
        mutationSequenceById.set(id, sequence);
        let settle = (): void => undefined;
        const settled = new Promise<void>((resolve) => {
            settle = resolve;
        });
        const settlement = { sequence, settled, settle };
        const active = activeMutationSettlementsById.get(id) ?? new Set<PreparedMutationSettlement>();
        active.add(settlement);
        activeMutationSettlementsById.set(id, active);
        return settlement;
    }

    function finishMutationSettlement(id: string, settlement: PreparedMutationSettlement | undefined): void {
        if (!settlement) {
            return;
        }
        settlement.settle();
        const active = activeMutationSettlementsById.get(id);
        active?.delete(settlement);
        if (active?.size === 0) {
            activeMutationSettlementsById.delete(id);
        }
    }

    async function waitForLaterMutationSettlements(id: string, sequence: number): Promise<void> {
        for (;;) {
            const later = [...(activeMutationSettlementsById.get(id) ?? [])].filter(
                (settlement) => settlement.sequence > sequence
            );
            if (later.length === 0) {
                return;
            }
            await Promise.all(later.map((settlement) => settlement.settled));
        }
    }

    function captureMutationSequence(id: string): number {
        return mutationSequenceById.get(id) ?? 0;
    }

    function isMutationSequenceCurrent(id: string, sequence: number): boolean {
        return (mutationSequenceById.get(id) ?? 0) === sequence;
    }

    function beginPromotionSettlement(id: string): PromotionSettlement {
        promotionSequenceById.set(id, (promotionSequenceById.get(id) ?? 0) + 1);
        let settle = (): void => undefined;
        const settled = new Promise<void>((resolve) => {
            settle = resolve;
        });
        const promotion = { settled, settle };
        const active = activePromotionSettlementsById.get(id) ?? new Set<PromotionSettlement>();
        active.add(promotion);
        activePromotionSettlementsById.set(id, active);
        return promotion;
    }

    function finishPromotionSettlement(id: string, promotion: PromotionSettlement | undefined): void {
        if (!promotion) {
            return;
        }
        promotion.settle();
        const active = activePromotionSettlementsById.get(id);
        active?.delete(promotion);
        if (active?.size === 0) {
            activePromotionSettlementsById.delete(id);
        }
    }

    async function waitForPromotionSettlements(id: string): Promise<void> {
        for (;;) {
            const active = activePromotionSettlementsById.get(id);
            if (!active || active.size === 0) {
                return;
            }
            await Promise.all([...active].map((promotion) => promotion.settled));
        }
    }

    function beginDiscardAttempt(id: string): void {
        activeDiscardCountById.set(id, (activeDiscardCountById.get(id) ?? 0) + 1);
    }

    function finishDiscardAttempt(id: string): void {
        const remaining = (activeDiscardCountById.get(id) ?? 1) - 1;
        if (remaining > 0) {
            activeDiscardCountById.set(id, remaining);
            return;
        }
        activeDiscardCountById.delete(id);
        clearProjectReservationEpochIfIdle(id);
    }

    function recordOrdinaryRuntimeMutation(id: string): void {
        invalidateReopen(id);
        runtimeOwnerById.set(id, { kind: 'ordinary', token: nextToken() });
        transactions.abort(id, 'promotion');
    }

    function recordRuntimeVacated(id: string): void {
        invalidateReopen(id);
        runtimeOwnerById.delete(id);
        nextToken();
        transactions.abort(id, 'promotion');
    }

    function beginProjectTransition(retainedIds?: ReadonlySet<string>): void {
        projectEpoch++;
        activeReopenTokenById.clear();
        transactions.abortAll('discard');
        transactions.abortAll('promotion');
        transactions.abortAll('reclamation');
        transactions.abortAll('recovery-cleanup');
        transactions.abortAll('reconciliation');
        for (const [id, owner] of runtimeOwnerById) {
            if (owner.kind === 'reservation') {
                runtimeOwnerById.delete(id);
                continue;
            }
            if (owner.kind === 'prepared' && owner.status === 'temporary') {
                runtimeOwnerById.delete(id);
                host.evictRuntime(id);
                continue;
            }
            if (!retainedIds?.has(id)) {
                runtimeOwnerById.delete(id);
            }
        }
    }

    function recordProjectReservations(ids: readonly string[]): void {
        for (const id of new Set(ids)) {
            signalProjectReservation(id, true);
        }
        for (const id of projectReservationEpochById.keys()) {
            clearProjectReservationEpochIfIdle(id);
        }
    }

    function signalProjectReservation(id: string, evictTemporaryRuntime: boolean): void {
        projectReservationEpochById.set(id, (projectReservationEpochById.get(id) ?? 0) + 1);
        invalidateReopen(id);
        transactions.abort(id, 'discard');
        transactions.abort(id, 'persistence');
        transactions.abort(id, 'reclamation');
        transactions.abort(id, 'recovery-cleanup');
        transactions.abort(id, 'reconciliation');
        transactions.abort(id, 'reopen');
        const runtimeOwner = runtimeOwnerById.get(id);
        if (evictTemporaryRuntime && runtimeOwner?.kind === 'prepared' && runtimeOwner.status === 'temporary') {
            evictPreparedRuntimeIfOwned(id, runtimeOwner.leaseId);
        }
    }

    function hasProjectReservation(id: string): boolean {
        return host.hasPinnedReservation(id) || provisionalProjectReservationCountById.has(id);
    }

    function hasProjectCollectionReservation(id: string): boolean {
        return hasProjectReservation(id) || projectCollectionProtectionCountById.has(id);
    }

    function hasPromotionBlockingProjectReservation(id: string): boolean {
        return promotionBlockingReservationCountById.has(id);
    }

    function beginProjectReservations(
        ids: readonly string[],
        { blockPromotions = false }: BeginProjectReservationsOptions = {}
    ): ProjectReservations {
        const reservedIds = [...new Set(ids)];
        const admittedProjectEpoch = projectEpoch;
        const reservationEpochById = new Map<string, number>();
        let active = true;
        for (const id of reservedIds) {
            provisionalProjectReservationCountById.set(id, (provisionalProjectReservationCountById.get(id) ?? 0) + 1);
            if (blockPromotions) {
                promotionBlockingReservationCountById.set(id, (promotionBlockingReservationCountById.get(id) ?? 0) + 1);
            }
            signalProjectReservation(id, false);
            reservationEpochById.set(id, projectReservationEpochById.get(id)!);
        }
        const finish = (): void => {
            if (!active) {
                return;
            }
            active = false;
            for (const id of reservedIds) {
                if (blockPromotions) {
                    const remainingPromotionBlocks = (promotionBlockingReservationCountById.get(id) ?? 1) - 1;
                    if (remainingPromotionBlocks > 0) {
                        promotionBlockingReservationCountById.set(id, remainingPromotionBlocks);
                    } else {
                        promotionBlockingReservationCountById.delete(id);
                    }
                }
                const remaining = (provisionalProjectReservationCountById.get(id) ?? 1) - 1;
                if (remaining > 0) {
                    provisionalProjectReservationCountById.set(id, remaining);
                } else {
                    provisionalProjectReservationCountById.delete(id);
                }
                clearProjectReservationEpochIfIdle(id);
            }
        };
        const isCurrent = (): boolean =>
            active &&
            projectEpoch === admittedProjectEpoch &&
            reservedIds.every(
                (id) =>
                    provisionalProjectReservationCountById.has(id) &&
                    projectReservationEpochById.get(id) === reservationEpochById.get(id)
            );
        return { isCurrent, promote: finish, release: finish };
    }

    function beginProjectDurabilityReservations(witness: ProjectDurabilityWitness): ProjectDurabilityReservations {
        const reservedIds = [...witness.ids];
        const admittedProjectEpoch = witness.projectEpoch;
        const reservationEpochById = new Map<string, number>();
        let active = isProjectDurabilityWitnessCurrent(witness);
        let strengthened = false;
        if (active) {
            for (const id of reservedIds) {
                projectCollectionProtectionCountById.set(id, (projectCollectionProtectionCountById.get(id) ?? 0) + 1);
            }
        }
        const isCurrent = (): boolean => {
            if (!active || projectEpoch !== admittedProjectEpoch || !isProjectDurabilityWitnessCurrent(witness)) {
                return false;
            }
            if (!strengthened) {
                return reservedIds.every((id) => projectCollectionProtectionCountById.has(id));
            }
            return reservedIds.every(
                (id) =>
                    provisionalProjectReservationCountById.has(id) &&
                    projectReservationEpochById.get(id) === reservationEpochById.get(id)
            );
        };
        const release = (): void => {
            if (!active) {
                return;
            }
            active = false;
            for (const id of reservedIds) {
                if (!strengthened) {
                    const remainingProtection = (projectCollectionProtectionCountById.get(id) ?? 1) - 1;
                    if (remainingProtection > 0) {
                        projectCollectionProtectionCountById.set(id, remainingProtection);
                    } else {
                        projectCollectionProtectionCountById.delete(id);
                    }
                    continue;
                }
                const remainingPromotionBlocks = (promotionBlockingReservationCountById.get(id) ?? 1) - 1;
                if (remainingPromotionBlocks > 0) {
                    promotionBlockingReservationCountById.set(id, remainingPromotionBlocks);
                } else {
                    promotionBlockingReservationCountById.delete(id);
                }
                const remainingReservations = (provisionalProjectReservationCountById.get(id) ?? 1) - 1;
                if (remainingReservations > 0) {
                    provisionalProjectReservationCountById.set(id, remainingReservations);
                } else {
                    provisionalProjectReservationCountById.delete(id);
                }
                clearProjectReservationEpochIfIdle(id);
            }
        };
        const strengthen = (): boolean => {
            if (strengthened) {
                return isCurrent();
            }
            if (!isCurrent()) {
                release();
                return false;
            }
            for (const id of reservedIds) {
                provisionalProjectReservationCountById.set(
                    id,
                    (provisionalProjectReservationCountById.get(id) ?? 0) + 1
                );
                promotionBlockingReservationCountById.set(id, (promotionBlockingReservationCountById.get(id) ?? 0) + 1);
                signalProjectReservation(id, false);
                reservationEpochById.set(id, projectReservationEpochById.get(id)!);
            }
            strengthened = true;
            for (const id of reservedIds) {
                const remainingProtection = (projectCollectionProtectionCountById.get(id) ?? 1) - 1;
                if (remainingProtection > 0) {
                    projectCollectionProtectionCountById.set(id, remainingProtection);
                } else {
                    projectCollectionProtectionCountById.delete(id);
                }
            }
            return isCurrent();
        };
        return { isCurrent, release, strengthen };
    }

    function captureProjectDurabilityWitness(ids: readonly string[]): ProjectDurabilityWitness {
        const uniqueIds = [...new Set(ids)];
        return {
            ids: uniqueIds,
            persistence: persistenceAttempts.capture(uniqueIds),
            projectEpoch,
            promotionSequenceById: new Map(uniqueIds.map((id) => [id, promotionSequenceById.get(id) ?? 0] as const)),
            promotionSettlements: uniqueIds.flatMap((id) =>
                [...(activePromotionSettlementsById.get(id) ?? [])].map((settlement) => settlement.settled)
            ),
        };
    }

    function isProjectDurabilityWitnessCurrent(witness: ProjectDurabilityWitness): boolean {
        return (
            projectEpoch === witness.projectEpoch &&
            persistenceAttempts.isCurrent(witness.persistence) &&
            witness.ids.every((id) => (promotionSequenceById.get(id) ?? 0) === witness.promotionSequenceById.get(id))
        );
    }

    function hasPendingProjectDurabilitySettlements(witness: ProjectDurabilityWitness): boolean {
        return witness.persistence.settlements.length > 0 || witness.promotionSettlements.length > 0;
    }

    async function waitForProjectDurabilityWitness(witness: ProjectDurabilityWitness): Promise<boolean> {
        await Promise.all([...witness.persistence.settlements, ...witness.promotionSettlements]);
        return isProjectDurabilityWitnessCurrent(witness);
    }

    function isRuntimeSlotAvailable(id: string, leaseId: string): boolean {
        const owner = runtimeOwnerById.get(id);
        if (!host.hasRuntime(id)) {
            return owner === undefined || (owner.kind === 'reservation' && owner.leaseId === leaseId);
        }
        return (
            owner?.kind === 'prepared' &&
            owner.leaseId === leaseId &&
            (owner.reservationLeaseId === undefined || owner.reservationLeaseId === leaseId)
        );
    }

    function isRuntimeSlotAvailableForPersist(id: string, leaseId: string): boolean {
        if (isRuntimeSlotAvailable(id, leaseId)) {
            return true;
        }
        const owner = runtimeOwnerById.get(id);
        if (
            !host.hasRuntime(id) &&
            owner?.kind === 'reservation' &&
            persistenceAttempts.isLeaseActive(id, owner.leaseId)
        ) {
            return true;
        }
        return (
            owner?.kind === 'prepared' &&
            owner.status === 'temporary' &&
            (owner.reservationLeaseId === leaseId || persistenceAttempts.isLeaseActive(id, owner.leaseId))
        );
    }

    function isPromotionCurrent(id: string, leaseId: string, admittedEpoch: number, admittedToken?: number): boolean {
        return (
            projectEpoch === admittedEpoch &&
            runtimeOwnerById.get(id)?.token === admittedToken &&
            isRuntimeSlotAvailable(id, leaseId)
        );
    }

    function isDiscardSuperseded(id: string, admittedEpoch: number, admittedReservationEpoch?: number): boolean {
        return (
            projectEpoch !== admittedEpoch ||
            hasProjectReservation(id) ||
            projectReservationEpochById.get(id) !== admittedReservationEpoch
        );
    }

    function publishPreparedRuntime(
        authority: PreparedPcmPublicationAuthority,
        id: string,
        leaseId: string,
        status: 'project-owned' | 'temporary',
        buffer: AudioBuffer,
        lastAccessed: number,
        persistenceRevision: string,
        origin: 'commit' | 'read'
    ): boolean {
        const published =
            origin === 'commit'
                ? authority.publishCommitted(buffer, lastAccessed, persistenceRevision)
                : authority.publishRead(buffer, lastAccessed, persistenceRevision);
        if (!published) {
            return false;
        }
        invalidateReopen(id);
        runtimeOwnerById.set(id, { kind: 'prepared', leaseId, persistenceRevision, status, token: nextToken() });
        return true;
    }

    function evictPreparedRuntimeIfOwned(id: string, leaseId: string, admittedToken?: number): void {
        const owner = runtimeOwnerById.get(id);
        if (
            owner?.kind !== 'prepared' ||
            owner.leaseId !== leaseId ||
            owner.status !== 'temporary' ||
            (admittedToken !== undefined && owner.token !== admittedToken)
        ) {
            return;
        }
        invalidateReopen(id);
        runtimeOwnerById.delete(id);
        nextToken();
        host.evictRuntime(id);
    }

    async function readDurableOwner(id: string): Promise<PreparedAudioBufferOwner | null | 'invalid'> {
        const database = await host.openDatabase();
        const transaction = database.transaction(host.metadataStoreName, 'readonly');
        const metadata = await awaitPreparedRequest(
            transaction.objectStore(host.metadataStoreName).get(id) as IDBRequest<
                PreparedAudioBufferMetadata | undefined
            >
        );
        await awaitPreparedTransaction(transaction);
        return readPreparedOwner(metadata);
    }

    async function discardTemporaryLeaseIfExact(
        id: string,
        leaseId: string,
        persistenceRevision: string
    ): Promise<void> {
        const database = await host.openDatabase();
        const transaction = database.transaction([host.bufferStoreName, host.metadataStoreName], 'readwrite');
        const tracked = transactions.track(id, 'reconciliation', transaction);
        try {
            const metadataStore = transaction.objectStore(host.metadataStoreName);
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
                transaction.objectStore(host.bufferStoreName).delete(id);
                metadataStore.delete(id);
            }
            await awaitPreparedTransaction(transaction);
        } finally {
            transactions.untrack(id, tracked);
        }
    }

    async function rollbackPromotionIfExact(id: string, leaseId: string, promotionRevision: string): Promise<boolean> {
        const database = await host.openDatabase();
        const transaction = database.transaction(host.metadataStoreName, 'readwrite');
        const tracked = transactions.track(id, 'reconciliation', transaction);
        let rolledBack = false;
        try {
            const metadataStore = transaction.objectStore(host.metadataStoreName);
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
            transactions.untrack(id, tracked);
        }
    }

    async function finalizePromotionIfExact(id: string, leaseId: string, promotionRevision: string): Promise<boolean> {
        const database = await host.openDatabase();
        const transaction = database.transaction(host.metadataStoreName, 'readwrite');
        const tracked = transactions.track(id, 'promotion', transaction);
        let finalized = false;
        try {
            const metadataStore = transaction.objectStore(host.metadataStoreName);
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
            transactions.untrack(id, tracked);
        }
    }

    function stagePreparedRecovery(
        recoveryStore: IDBObjectStore,
        id: string,
        revision: string,
        operation: PreparedAudioBufferRecoveryMetadata['operation'],
        data: PreparedSerializedAudioBuffer,
        metadata: PreparedAudioBufferMetadata
    ): void {
        recoveryStore.put(
            {
                data,
                id,
                metadata,
                operation,
                revision,
                schemaVersion: 1,
                stagedAtMs: Date.now(),
            } satisfies PreparedAudioBufferRecoveryRecord,
            id
        );
    }

    async function restorePreparedRecoveryInTransaction(
        bufferStore: IDBObjectStore,
        metadataStore: IDBObjectStore,
        recoveryStore: IDBObjectStore,
        id: string,
        revision: string,
        publicationAuthority: PreparedPcmPublicationAuthority
    ): Promise<boolean> {
        const [recoveryValue, currentData, currentMetadata] = await Promise.all([
            awaitPreparedRequest(recoveryStore.get(id) as IDBRequest<unknown>),
            awaitPreparedRequest(bufferStore.get(id) as IDBRequest<PreparedSerializedAudioBuffer | undefined>),
            awaitPreparedRequest(metadataStore.get(id) as IDBRequest<PreparedAudioBufferMetadata | undefined>),
        ]);
        const recovery = readPreparedAudioRecoveryRecord(recoveryValue);
        if (
            recovery?.id !== id ||
            recovery.revision !== revision ||
            currentData !== undefined ||
            currentMetadata !== undefined
        ) {
            return false;
        }
        const owner = readPreparedOwner(recovery.metadata);
        if (owner === null || owner === 'invalid' || !publicationAuthority.acceptsRead(owner.persistenceRevision)) {
            return false;
        }
        bufferStore.put(recovery.data, id);
        metadataStore.put(
            { ...recovery.metadata, preparedOwner: finalizedOwner(owner) } satisfies PreparedAudioBufferMetadata,
            id
        );
        recoveryStore.delete(id);
        return true;
    }

    async function restorePreparedRecoveryIfExact(
        id: string,
        revision: string,
        publicationAuthority = host.capturePcmPublicationAuthority(id)
    ): Promise<boolean> {
        const database = await host.openDatabase();
        const transaction = database.transaction(
            [host.bufferStoreName, host.metadataStoreName, host.recoveryStoreName],
            'readwrite'
        );
        const tracked = transactions.track(id, 'reconciliation', transaction);
        try {
            const restored = await restorePreparedRecoveryInTransaction(
                transaction.objectStore(host.bufferStoreName),
                transaction.objectStore(host.metadataStoreName),
                transaction.objectStore(host.recoveryStoreName),
                id,
                revision,
                publicationAuthority
            );
            await awaitPreparedTransaction(transaction);
            return restored;
        } finally {
            transactions.untrack(id, tracked);
        }
    }

    async function deletePreparedRecoveryIfExact(
        id: string,
        revision: string,
        persistenceRevision: string
    ): Promise<'deleted' | 'failed' | 'superseded'> {
        const admittedReservationEpoch = projectReservationEpochById.get(id);
        const database = await host.openDatabase();
        if (hasProjectReservation(id)) {
            return 'failed';
        }
        const transaction = database.transaction(
            [host.bufferStoreName, host.metadataStoreName, host.recoveryStoreName],
            'readwrite'
        );
        const tracked = transactions.track(id, 'recovery-cleanup', transaction);
        try {
            const bufferStore = transaction.objectStore(host.bufferStoreName);
            const metadataStore = transaction.objectStore(host.metadataStoreName);
            const recoveryStore = transaction.objectStore(host.recoveryStoreName);
            const [recoveryValue, currentData, currentMetadata] = await Promise.all([
                awaitPreparedRequest(recoveryStore.get(id) as IDBRequest<unknown>),
                awaitPreparedRequest(bufferStore.get(id) as IDBRequest<PreparedSerializedAudioBuffer | undefined>),
                awaitPreparedRequest(metadataStore.get(id) as IDBRequest<PreparedAudioBufferMetadata | undefined>),
            ]);
            const recovery = readPreparedAudioRecoveryRecord(recoveryValue);
            let deletedFinalRecovery: PreparedAudioBufferRecoveryRecord | undefined;
            let result: 'deleted' | 'failed' | 'superseded' = 'failed';
            if (recovery?.id === id && recovery.revision === revision) {
                if (currentData === undefined && currentMetadata === undefined) {
                    recoveryStore.delete(id);
                    deletedFinalRecovery = recovery;
                    result = 'deleted';
                } else if (
                    currentData !== undefined &&
                    currentMetadata !== undefined &&
                    ((host.isValidSerializedBuffer(currentData) &&
                        Number.isFinite(currentMetadata.lastAccessed) &&
                        currentMetadata.sizeInBytes === currentData.sizeInBytes) ||
                        readDurableAudioBufferRevision(currentData, currentMetadata) !== null)
                ) {
                    const currentOwner = readPreparedOwner(currentMetadata);
                    if (currentOwner === null) {
                        recoveryStore.delete(id);
                        result = 'deleted';
                    } else if (currentOwner !== 'invalid' && currentOwner.persistenceRevision !== persistenceRevision) {
                        recoveryStore.delete(id);
                        result = 'superseded';
                    }
                }
            }
            await awaitPreparedTransaction(transaction);
            if (
                result === 'deleted' &&
                deletedFinalRecovery !== undefined &&
                (hasProjectReservation(id) || projectReservationEpochById.get(id) !== admittedReservationEpoch)
            ) {
                const reconciliation = database.transaction(host.recoveryStoreName, 'readwrite');
                const reconciliationStore = reconciliation.objectStore(host.recoveryStoreName);
                const currentRecovery = await awaitPreparedRequest(reconciliationStore.get(id) as IDBRequest<unknown>);
                if (currentRecovery === undefined) {
                    reconciliationStore.put(deletedFinalRecovery, id);
                }
                await awaitPreparedTransaction(reconciliation);
                return 'failed';
            }
            return result;
        } finally {
            transactions.untrack(id, tracked);
        }
    }

    async function recoverProjectReservations(
        ids: readonly string[],
        reservations?: ProjectReservations
    ): Promise<void> {
        const uniqueIds = [...new Set(ids)];
        if (uniqueIds.length === 0) {
            return;
        }
        if (uniqueIds.some(hasProjectReservation) && reservations?.isCurrent() !== true) {
            return;
        }
        const publicationAuthorityById = new Map(
            uniqueIds.map((id) => [id, host.capturePcmPublicationAuthority(id)] as const)
        );
        const database = await host.openDatabase();
        const presenceTransaction = database.transaction(
            [host.bufferStoreName, host.metadataStoreName, host.recoveryStoreName],
            'readonly'
        );
        const presenceStore = presenceTransaction.objectStore(host.recoveryStoreName);
        const presenceMetadataStore = presenceTransaction.objectStore(host.metadataStoreName);
        const [presenceValues, legacyPresenceValues] = await Promise.all([
            Promise.all(uniqueIds.map((id) => awaitPreparedRequest(presenceStore.get(id) as IDBRequest<unknown>))),
            Promise.all(
                uniqueIds.map((id) =>
                    awaitPreparedRequest(presenceMetadataStore.get(preparedAudioRecoveryKey(id)) as IDBRequest<unknown>)
                )
            ),
        ]);
        await awaitPreparedTransaction(presenceTransaction);
        const hasRecovery = uniqueIds.some((id, index) => {
            const recovery = readPreparedAudioRecoveryRecord(presenceValues[index]);
            const legacyRecovery = readPreparedAudioRecoveryMetadata(legacyPresenceValues[index]);
            return recovery?.id === id || legacyRecovery?.id === id;
        });
        if (!hasRecovery) {
            return;
        }
        const transaction = database.transaction(
            [host.bufferStoreName, host.metadataStoreName, host.recoveryStoreName],
            'readwrite'
        );
        const recoveryStore = transaction.objectStore(host.recoveryStoreName);
        const bufferStore = transaction.objectStore(host.bufferStoreName);
        const metadataStore = transaction.objectStore(host.metadataStoreName);
        const [recoveryValues, legacyRecoveryValues, legacyDataValues] = await Promise.all([
            Promise.all(uniqueIds.map((id) => awaitPreparedRequest(recoveryStore.get(id) as IDBRequest<unknown>))),
            Promise.all(
                uniqueIds.map((id) =>
                    awaitPreparedRequest(metadataStore.get(preparedAudioRecoveryKey(id)) as IDBRequest<unknown>)
                )
            ),
            Promise.all(
                uniqueIds.map((id) =>
                    awaitPreparedRequest(
                        bufferStore.get(preparedAudioRecoveryKey(id)) as IDBRequest<
                            PreparedSerializedAudioBuffer | undefined
                        >
                    )
                )
            ),
        ]);
        const recoveryById = new Map<string, string>();
        for (let index = 0; index < uniqueIds.length; index++) {
            const id = uniqueIds[index]!;
            const recovery = readPreparedAudioRecoveryRecord(recoveryValues[index]);
            if (recovery?.id === id) {
                recoveryById.set(id, recovery.revision);
                continue;
            }
            const legacyRecovery = readPreparedAudioRecoveryMetadata(legacyRecoveryValues[index]);
            const legacyData = legacyDataValues[index];
            if (
                legacyRecovery?.id === id &&
                legacyData !== undefined &&
                isValidPreparedAudioBufferPair(legacyData, legacyRecovery.metadata)
            ) {
                stagePreparedRecovery(
                    recoveryStore,
                    id,
                    legacyRecovery.revision,
                    legacyRecovery.operation,
                    legacyData,
                    legacyRecovery.metadata
                );
                bufferStore.delete(preparedAudioRecoveryKey(id));
                metadataStore.delete(preparedAudioRecoveryKey(id));
                recoveryById.set(id, legacyRecovery.revision);
            }
        }
        const tracked = [...recoveryById].map(([id]) => ({
            id,
            transaction: transactions.track(id, 'reconciliation', transaction),
        }));
        try {
            for (const [id, revision] of recoveryById) {
                await restorePreparedRecoveryInTransaction(
                    bufferStore,
                    metadataStore,
                    recoveryStore,
                    id,
                    revision,
                    publicationAuthorityById.get(id)!
                );
            }
            await awaitPreparedTransaction(transaction);
        } finally {
            for (const { id, transaction: trackedTransaction } of tracked) {
                transactions.untrack(id, trackedTransaction);
            }
        }
    }

    async function captureProjectRecoveryRevisions(
        witness: ProjectDurabilityWitness
    ): Promise<ReadonlyMap<string, string | null> | null> {
        if (!isProjectDurabilityWitnessCurrent(witness)) {
            return null;
        }
        if (witness.ids.length === 0) {
            return new Map();
        }
        const database = await host.openDatabase();
        if (!isProjectDurabilityWitnessCurrent(witness)) {
            return null;
        }
        const transaction = database.transaction(host.recoveryStoreName, 'readonly');
        const recoveryStore = transaction.objectStore(host.recoveryStoreName);
        const values = await Promise.all(
            witness.ids.map((id) => awaitPreparedRequest(recoveryStore.get(id) as IDBRequest<unknown>))
        );
        await awaitPreparedTransaction(transaction);
        if (!isProjectDurabilityWitnessCurrent(witness)) {
            return null;
        }
        return new Map(
            witness.ids.map((id, index) => {
                const recovery = readPreparedAudioRecoveryRecord(values[index]);
                return [id, recovery?.id === id ? recovery.revision : null] as const;
            })
        );
    }

    async function recoverCapturedProjectReservations(
        recoveryRevisions: ReadonlyMap<string, string | null>,
        witness: ProjectDurabilityWitness,
        reservations: Pick<ProjectReservations, 'isCurrent'>
    ): Promise<'failed' | 'recovered' | 'superseded'> {
        if (!isProjectDurabilityWitnessCurrent(witness) || !reservations.isCurrent()) {
            return 'superseded';
        }
        const recoveryIds = witness.ids.filter((id) => recoveryRevisions.get(id) !== null);
        if (recoveryIds.length === 0) {
            return 'recovered';
        }
        const publicationAuthorityById = new Map(
            recoveryIds.map((id) => [id, host.capturePcmPublicationAuthority(id)] as const)
        );
        let tracked: Array<{ id: string; transaction: PreparedTransaction }> = [];
        try {
            const database = await host.openDatabase();
            if (!isProjectDurabilityWitnessCurrent(witness) || !reservations.isCurrent()) {
                return 'superseded';
            }
            const transaction = database.transaction(
                [host.bufferStoreName, host.metadataStoreName, host.recoveryStoreName],
                'readwrite'
            );
            tracked = recoveryIds.map((id) => ({
                id,
                transaction: transactions.track(id, 'reconciliation', transaction),
            }));
            const bufferStore = transaction.objectStore(host.bufferStoreName);
            const metadataStore = transaction.objectStore(host.metadataStoreName);
            const recoveryStore = transaction.objectStore(host.recoveryStoreName);
            const snapshots = await Promise.all(
                recoveryIds.map(async (id) => {
                    const [data, metadata, recoveryValue] = await Promise.all([
                        awaitPreparedRequest(
                            bufferStore.get(id) as IDBRequest<PreparedSerializedAudioBuffer | undefined>
                        ),
                        awaitPreparedRequest(
                            metadataStore.get(id) as IDBRequest<PreparedAudioBufferMetadata | undefined>
                        ),
                        awaitPreparedRequest(recoveryStore.get(id) as IDBRequest<unknown>),
                    ]);
                    return { data, id, metadata, recoveryValue };
                })
            );
            if (!isProjectDurabilityWitnessCurrent(witness) || !reservations.isCurrent()) {
                try {
                    await abortPreparedTransaction(transaction);
                } catch {
                    // Expected abort after a project/source reservation supersedes this recovery.
                }
                return 'superseded';
            }
            for (const snapshot of snapshots) {
                const recovery = readPreparedAudioRecoveryRecord(snapshot.recoveryValue);
                const actualRevision = recovery?.id === snapshot.id ? recovery.revision : null;
                if (actualRevision !== recoveryRevisions.get(snapshot.id)) {
                    try {
                        await abortPreparedTransaction(transaction);
                    } catch {
                        // The recovery source changed after admission.
                    }
                    return 'superseded';
                }
                if (
                    snapshot.data !== undefined ||
                    snapshot.metadata !== undefined ||
                    recovery === null ||
                    actualRevision === null
                ) {
                    continue;
                }
                const owner = readPreparedOwner(recovery.metadata);
                if (
                    owner === null ||
                    owner === 'invalid' ||
                    owner.status !== 'project-owned' ||
                    requiresPromotionReconciliation(owner)
                ) {
                    continue;
                }
                if (!publicationAuthorityById.get(snapshot.id)!.acceptsRead(owner.persistenceRevision)) {
                    try {
                        await abortPreparedTransaction(transaction);
                    } catch {
                        // A known source cannot be replaced from a mismatched recovery record.
                    }
                    return 'superseded';
                }
                bufferStore.put(recovery.data, snapshot.id);
                metadataStore.put(recovery.metadata, snapshot.id);
                recoveryStore.delete(snapshot.id);
            }
            await awaitPreparedTransaction(transaction);
            return isProjectDurabilityWitnessCurrent(witness) && reservations.isCurrent() ? 'recovered' : 'superseded';
        } catch {
            return isProjectDurabilityWitnessCurrent(witness) && reservations.isCurrent() ? 'failed' : 'superseded';
        } finally {
            for (const entry of tracked) {
                transactions.untrack(entry.id, entry.transaction);
            }
        }
    }

    async function readPreparedRuntimeSnapshot(
        id: string,
        leaseId: string
    ): Promise<PreparedRuntimeSnapshot | undefined> {
        const database = await host.openDatabase();
        const transaction = database.transaction([host.bufferStoreName, host.metadataStoreName], 'readonly');
        const [data, metadata] = await Promise.all([
            awaitPreparedRequest(
                transaction.objectStore(host.bufferStoreName).get(id) as IDBRequest<
                    PreparedSerializedAudioBuffer | undefined
                >
            ),
            awaitPreparedRequest(
                transaction.objectStore(host.metadataStoreName).get(id) as IDBRequest<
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
            buffer: host.createRuntimeBuffer(data),
            lastAccessed: metadata.lastAccessed,
            owner,
        };
    }

    async function persist(
        { data, id, leaseId }: PersistPreparedAudioBufferInput,
        runStoragePhase: RunPreparedAudioStoragePhase
    ) {
        let admittedOwner: RuntimeOwner | undefined;
        let admittedProjectEpoch: number | undefined;
        let admittedReservationEpoch: number | undefined;
        let admittedToken: number | undefined;
        let attempt: PreparedPersistenceAttempt | undefined;
        let generation: number | undefined;
        let mutationSettlement: PreparedMutationSettlement | undefined;
        let activePersistenceRevision: string | undefined;
        let persistenceRevision: string | undefined;
        try {
            const invalidIdentity = preparedIdentityFailure(id, leaseId);
            if (invalidIdentity) {
                return { status: 'failed' as const, reason: invalidIdentity };
            }
            if (hasProjectReservation(id)) {
                return { status: 'failed' as const, reason: 'Prepared audio buffer ID is reserved by the project.' };
            }
            if (!isRuntimeSlotAvailableForPersist(id, leaseId)) {
                return { status: 'failed' as const, reason: 'Prepared audio buffer ID is already occupied.' };
            }

            mutationSettlement = beginMutationSettlement(id);
            transactions.abort(id, 'promotion');
            transactions.abort(id, 'reclamation');
            const publicationAuthority = host.capturePcmPublicationAuthority(id);
            admittedOwner = runtimeOwnerById.get(id);
            admittedToken = nextToken();
            if (admittedOwner?.kind === 'prepared') {
                runtimeOwnerById.set(id, { ...admittedOwner, reservationLeaseId: leaseId, token: admittedToken });
            } else {
                runtimeOwnerById.set(id, { kind: 'reservation', leaseId, token: admittedToken });
            }
            admittedProjectEpoch = projectEpoch;
            admittedReservationEpoch = projectReservationEpochById.get(id);
            generation = host.claimDurableMutation(id);
            attempt = persistenceAttempts.register(id, generation, leaseId);
            persistenceRevision = crypto.randomUUID();
            activePersistenceRevision = persistenceRevision;
            recordActivePersistenceRevision(id, leaseId, activePersistenceRevision);

            let committedData = data;
            let committedPersistenceRevision = persistenceRevision;
            const primary = await runStoragePhase(async () => {
                let trackedTransaction: PreparedTransaction | undefined;
                let wroteTemporaryRow = false;
                try {
                    const database = await host.openDatabase();
                    if (!host.isDurableMutationCurrent(id, generation!)) {
                        return { kind: 'superseded' as const };
                    }
                    const transaction = database.transaction(
                        [host.bufferStoreName, host.metadataStoreName],
                        'readwrite'
                    );
                    trackedTransaction = transactions.track(id, 'persistence', transaction);
                    const bufferStore = transaction.objectStore(host.bufferStoreName);
                    const metadataStore = transaction.objectStore(host.metadataStoreName);
                    const [existingData, existingMetadata] = await Promise.all([
                        awaitPreparedRequest(
                            bufferStore.get(id) as IDBRequest<PreparedSerializedAudioBuffer | undefined>
                        ),
                        awaitPreparedRequest(
                            metadataStore.get(id) as IDBRequest<PreparedAudioBufferMetadata | undefined>
                        ),
                    ]);
                    if (
                        projectEpoch !== admittedProjectEpoch ||
                        hasProjectReservation(id) ||
                        projectReservationEpochById.get(id) !== admittedReservationEpoch
                    ) {
                        await abortPreparedTransaction(transaction);
                    }
                    const existingOwner = readPreparedOwner(existingMetadata);
                    const retryingExactLease =
                        existingOwner !== 'invalid' &&
                        existingOwner?.status === 'temporary' &&
                        existingOwner.leaseId === leaseId;
                    if (retryingExactLease) {
                        if (
                            existingData === undefined ||
                            existingMetadata === undefined ||
                            !isValidPreparedAudioBufferPair(existingData, existingMetadata)
                        ) {
                            await awaitPreparedTransaction(transaction);
                            return {
                                kind: 'complete' as const,
                                result: {
                                    status: 'failed' as const,
                                    reason: 'Prepared audio PCM metadata is invalid.',
                                },
                            };
                        }
                        if (!serializedBuffersEqual(existingData, data)) {
                            await awaitPreparedTransaction(transaction);
                            return {
                                kind: 'complete' as const,
                                result: {
                                    status: 'failed' as const,
                                    reason: 'Prepared audio retry does not match its durable PCM.',
                                },
                            };
                        }
                        const invalidationWitness: PreparedPcmInvalidationWitness =
                            existingOwner.persistenceRevision !== undefined &&
                            publicationAuthority.acceptsRead(existingOwner.persistenceRevision)
                                ? { kind: 'read', persistenceRevision: existingOwner.persistenceRevision }
                                : { kind: 'preserve' };
                        if (
                            !host.isDurableMutationCurrent(id, generation!) ||
                            !publicationAuthority.invalidate(invalidationWitness)
                        ) {
                            await abortRejectedPreparedTransition(transaction);
                            return { kind: 'superseded' as const };
                        }
                        committedData = existingData;
                        if (existingOwner.persistenceRevision === undefined) {
                            metadataStore.put(
                                {
                                    ...existingMetadata,
                                    preparedOwner: { ...existingOwner, persistenceRevision },
                                } satisfies PreparedAudioBufferMetadata,
                                id
                            );
                        } else {
                            committedPersistenceRevision = existingOwner.persistenceRevision;
                            if (activePersistenceRevision !== committedPersistenceRevision) {
                                if (activePersistenceRevision !== undefined) {
                                    removeActivePersistenceRevision(id, leaseId, activePersistenceRevision);
                                }
                                activePersistenceRevision = committedPersistenceRevision;
                                recordActivePersistenceRevision(id, leaseId, activePersistenceRevision);
                            }
                        }
                        await awaitPreparedTransaction(transaction);
                    } else {
                        const occupied = existingData !== undefined || existingMetadata !== undefined;
                        const replaceableActiveOwner =
                            existingOwner !== 'invalid' &&
                            existingOwner?.status === 'temporary' &&
                            (persistenceAttempts.isLeaseActive(id, existingOwner.leaseId) ||
                                (admittedOwner?.kind === 'prepared' &&
                                    admittedOwner.status === 'temporary' &&
                                    admittedOwner.leaseId === existingOwner.leaseId));
                        if (!isRuntimeSlotAvailableForPersist(id, leaseId) || (occupied && !replaceableActiveOwner)) {
                            await awaitPreparedTransaction(transaction);
                            return {
                                kind: 'complete' as const,
                                result: {
                                    status: 'failed' as const,
                                    reason: 'Prepared audio buffer ID is already occupied.',
                                },
                            };
                        }
                        if (
                            !host.isDurableMutationCurrent(id, generation!) ||
                            !publicationAuthority.invalidate({ kind: 'preserve' })
                        ) {
                            await abortRejectedPreparedTransition(transaction);
                            return { kind: 'superseded' as const };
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
                        wroteTemporaryRow = true;
                        await awaitPreparedTransaction(transaction);
                    }
                    if (hasProjectReservation(id) || projectReservationEpochById.get(id) !== admittedReservationEpoch) {
                        if (wroteTemporaryRow) {
                            await discardTemporaryLeaseIfExact(id, leaseId, persistenceRevision!);
                        }
                        return {
                            kind: 'complete' as const,
                            result: {
                                status: 'failed' as const,
                                reason: 'Prepared audio buffer ID is reserved by the project.',
                            },
                        };
                    }
                    if (!host.isDurableMutationCurrent(id, generation!)) {
                        return { kind: 'reconcile' as const };
                    }
                    const currentOwner = runtimeOwnerById.get(id);
                    if (
                        projectEpoch === admittedProjectEpoch &&
                        !hasProjectReservation(id) &&
                        projectReservationEpochById.get(id) === admittedReservationEpoch &&
                        currentOwner?.token === admittedToken &&
                        isRuntimeSlotAvailableForPersist(id, leaseId)
                    ) {
                        if (
                            !publishPreparedRuntime(
                                publicationAuthority,
                                id,
                                leaseId,
                                'temporary',
                                host.createRuntimeBuffer(committedData),
                                committedData.lastAccessed,
                                committedPersistenceRevision,
                                'commit'
                            )
                        ) {
                            return { kind: 'superseded' as const };
                        }
                    }
                    return {
                        kind: 'complete' as const,
                        result: { status: 'persisted' as const, bufferId: id, leaseId },
                    };
                } finally {
                    transactions.untrack(id, trackedTransaction);
                }
            });

            if (primary.kind === 'superseded') {
                return { status: 'failed' as const, reason: 'Prepared audio persistence was superseded.' };
            }
            if (primary.kind === 'complete') {
                return primary.result;
            }

            for (;;) {
                await persistenceAttempts.waitForSuperseding(id, generation);
                await waitForLaterMutationSettlements(id, mutationSettlement.sequence);
                const sequenceWitness = captureMutationSequence(id);
                const reconciliation = await runStoragePhase(async () => {
                    if (!isMutationSequenceCurrent(id, sequenceWitness)) {
                        return { kind: 'retry' as const };
                    }
                    const owner = await readDurableOwner(id);
                    if (!isMutationSequenceCurrent(id, sequenceWitness)) {
                        return { kind: 'retry' as const };
                    }
                    if (
                        owner === 'invalid' ||
                        owner?.leaseId !== leaseId ||
                        owner.persistenceRevision !== committedPersistenceRevision
                    ) {
                        return {
                            kind: 'complete' as const,
                            result: {
                                status: 'failed' as const,
                                reason: 'Prepared audio persistence was superseded.',
                            },
                        };
                    }
                    if (requiresPromotionReconciliation(owner)) {
                        if ((activePromotionSettlementsById.get(id)?.size ?? 0) > 0) {
                            return { kind: 'wait-for-promotions' as const };
                        }
                        return {
                            kind: 'complete' as const,
                            result: {
                                status: 'failed' as const,
                                reason: 'Prepared audio ownership requires reconciliation.',
                            },
                        };
                    }
                    const reconciliationPublicationAuthority = host.capturePcmPublicationAuthority(id);
                    const snapshot = await readPreparedRuntimeSnapshot(id, leaseId);
                    if (!isMutationSequenceCurrent(id, sequenceWitness)) {
                        return { kind: 'retry' as const };
                    }
                    if (snapshot !== undefined && snapshot.owner.persistenceRevision !== committedPersistenceRevision) {
                        return {
                            kind: 'complete' as const,
                            result: {
                                status: 'failed' as const,
                                reason: 'Prepared audio persistence was superseded.',
                            },
                        };
                    }
                    committedPersistenceRevision = owner.persistenceRevision ?? committedPersistenceRevision;
                    const currentOwner = runtimeOwnerById.get(id);
                    if (
                        snapshot !== undefined &&
                        projectEpoch === admittedProjectEpoch &&
                        !hasProjectReservation(id) &&
                        projectReservationEpochById.get(id) === admittedReservationEpoch &&
                        ((currentOwner?.token === admittedToken && isRuntimeSlotAvailableForPersist(id, leaseId)) ||
                            (currentOwner === undefined && !host.hasRuntime(id)))
                    ) {
                        if (
                            !publishPreparedRuntime(
                                reconciliationPublicationAuthority,
                                id,
                                leaseId,
                                snapshot.owner.status,
                                snapshot.buffer,
                                snapshot.lastAccessed,
                                snapshot.owner.persistenceRevision ?? committedPersistenceRevision,
                                'commit'
                            )
                        ) {
                            return {
                                kind: 'complete' as const,
                                result: {
                                    status: 'failed' as const,
                                    reason: 'Prepared audio persistence was superseded.',
                                },
                            };
                        }
                    }
                    return {
                        kind: 'complete' as const,
                        result: { status: 'persisted' as const, bufferId: id, leaseId },
                    };
                });
                if (reconciliation.kind === 'retry') {
                    continue;
                }
                if (reconciliation.kind === 'wait-for-promotions') {
                    await waitForPromotionSettlements(id);
                    continue;
                }
                return reconciliation.result;
            }
        } catch (error) {
            if (error instanceof PreparedAudioStoragePhaseUnavailableError) {
                throw error.cause;
            }
            if (
                admittedProjectEpoch !== undefined &&
                (hasProjectReservation(id) || projectReservationEpochById.get(id) !== admittedReservationEpoch)
            ) {
                return { status: 'failed' as const, reason: 'Prepared audio buffer ID is reserved by the project.' };
            }
            return { status: 'failed' as const, reason: failureReason(error) };
        } finally {
            if (admittedToken !== undefined) {
                const runtimeOwner = runtimeOwnerById.get(id);
                if (
                    runtimeOwner?.kind === 'prepared' &&
                    runtimeOwner.reservationLeaseId === leaseId &&
                    runtimeOwner.token === admittedToken
                ) {
                    runtimeOwnerById.set(id, {
                        kind: 'prepared',
                        leaseId: runtimeOwner.leaseId,
                        persistenceRevision: runtimeOwner.persistenceRevision,
                        status: runtimeOwner.status,
                        token: runtimeOwner.token,
                    });
                } else if (
                    runtimeOwner?.kind === 'reservation' &&
                    runtimeOwner.leaseId === leaseId &&
                    runtimeOwner.token === admittedToken
                ) {
                    runtimeOwnerById.delete(id);
                }
            }
            if (attempt !== undefined) {
                persistenceAttempts.unregister(id, leaseId, attempt);
            }
            if (activePersistenceRevision !== undefined) {
                removeActivePersistenceRevision(id, leaseId, activePersistenceRevision);
            }
            if (generation !== undefined) {
                host.finishDurableMutation(id, generation);
            }
            finishMutationSettlement(id, mutationSettlement);
        }
    }

    async function reopen(
        { context, id, leaseId }: ReopenPreparedAudioBufferInput,
        runStoragePhase: RunPreparedAudioStoragePhase
    ) {
        let admittedProjectEpoch: number | undefined;
        let admittedToken: number | undefined;
        let publicationAuthority: PreparedPcmPublicationAuthority | undefined;
        let reopenToken: number | undefined;
        try {
            const invalidIdentity = preparedIdentityFailure(id, leaseId);
            if (invalidIdentity) {
                return { status: 'failed' as const, reason: invalidIdentity };
            }
            if (hasProjectReservation(id)) {
                return { status: 'failed' as const, reason: 'Prepared audio buffer ID is reserved by the project.' };
            }
            if (!isRuntimeSlotAvailable(id, leaseId)) {
                return { status: 'failed' as const, reason: 'Prepared audio buffer ID is already occupied.' };
            }

            transactions.abort(id, 'reclamation');
            admittedToken = runtimeOwnerById.get(id)?.token;
            admittedProjectEpoch = projectEpoch;
            reopenToken = ++nextReopenToken;
            activeReopenTokenById.set(id, reopenToken);

            return await runStoragePhase(async () => {
                let trackedTransaction: PreparedTransaction | undefined;
                try {
                    publicationAuthority = host.capturePcmPublicationAuthority(id);
                    const database = await host.openDatabase();
                    const transaction = database.transaction(
                        [host.bufferStoreName, host.metadataStoreName],
                        'readonly'
                    );
                    trackedTransaction = transactions.track(id, 'reopen', transaction);
                    const [data, metadata] = await Promise.all([
                        awaitPreparedRequest(
                            transaction.objectStore(host.bufferStoreName).get(id) as IDBRequest<
                                PreparedSerializedAudioBuffer | undefined
                            >
                        ),
                        awaitPreparedRequest(
                            transaction.objectStore(host.metadataStoreName).get(id) as IDBRequest<
                                PreparedAudioBufferMetadata | undefined
                            >
                        ),
                    ]);
                    await awaitPreparedTransaction(transaction);
                    if (hasProjectReservation(id)) {
                        return {
                            status: 'failed' as const,
                            reason: 'Prepared audio buffer ID is reserved by the project.',
                        };
                    }
                    const currentOwner = runtimeOwnerById.get(id);
                    if (
                        projectEpoch !== admittedProjectEpoch ||
                        currentOwner?.token !== admittedToken ||
                        activeReopenTokenById.get(id) !== reopenToken
                    ) {
                        return { status: 'failed' as const, reason: 'Prepared audio reopen was superseded.' };
                    }
                    if (!data || !metadata) {
                        return { status: 'missing' as const };
                    }
                    let owner = readPreparedOwner(metadata);
                    if (owner === 'invalid') {
                        return { status: 'failed' as const, reason: 'Prepared audio ownership metadata is invalid.' };
                    }
                    if (!owner || owner.leaseId !== leaseId) {
                        return { status: 'mismatched' as const };
                    }
                    if (!publicationAuthority.acceptsRead(owner.persistenceRevision)) {
                        return { status: 'mismatched' as const };
                    }
                    if (requiresPromotionReconciliation(owner)) {
                        const reconciled = await rollbackPromotionIfExact(id, leaseId, owner.promotionRevision);
                        if (!reconciled) {
                            return {
                                status: 'failed' as const,
                                reason: 'Prepared audio ownership reconciliation failed.',
                            };
                        }
                        owner = temporaryOwner(owner);
                    }
                    if (!host.isValidSerializedBuffer(data)) {
                        return { status: 'failed' as const, reason: 'Prepared audio PCM is invalid.' };
                    }
                    if (!Number.isFinite(metadata.lastAccessed) || metadata.sizeInBytes !== data.sizeInBytes) {
                        return { status: 'failed' as const, reason: 'Prepared audio metadata does not match its PCM.' };
                    }
                    if (hasProjectReservation(id)) {
                        return {
                            status: 'failed' as const,
                            reason: 'Prepared audio buffer ID is reserved by the project.',
                        };
                    }
                    if (!isRuntimeSlotAvailable(id, leaseId)) {
                        return { status: 'failed' as const, reason: 'Prepared audio buffer ID is already occupied.' };
                    }
                    if (
                        projectEpoch !== admittedProjectEpoch ||
                        runtimeOwnerById.get(id)?.token !== admittedToken ||
                        activeReopenTokenById.get(id) !== reopenToken
                    ) {
                        return { status: 'failed' as const, reason: 'Prepared audio reopen was superseded.' };
                    }
                    const length = data.channelData[0]!.length;
                    const buffer = context.createBuffer(data.numberOfChannels, length, data.sampleRate);
                    for (let channel = 0; channel < data.numberOfChannels; channel++) {
                        buffer.getChannelData(channel).set(data.channelData[channel]!);
                    }
                    if (
                        !publishPreparedRuntime(
                            publicationAuthority,
                            id,
                            leaseId,
                            owner.status,
                            buffer,
                            metadata.lastAccessed,
                            owner.persistenceRevision!,
                            'read'
                        )
                    ) {
                        return { status: 'failed' as const, reason: 'Prepared audio reopen was superseded.' };
                    }
                    return { status: 'reopened' as const, bufferId: id, ownership: owner.status };
                } finally {
                    transactions.untrack(id, trackedTransaction);
                }
            });
        } catch (error) {
            if (error instanceof PreparedAudioStoragePhaseUnavailableError) {
                throw error.cause;
            }
            if (
                admittedProjectEpoch !== undefined &&
                (projectEpoch !== admittedProjectEpoch ||
                    runtimeOwnerById.get(id)?.token !== admittedToken ||
                    activeReopenTokenById.get(id) !== reopenToken)
            ) {
                return { status: 'failed' as const, reason: 'Prepared audio reopen was superseded.' };
            }
            return { status: 'failed' as const, reason: failureReason(error) };
        } finally {
            if (reopenToken !== undefined && activeReopenTokenById.get(id) === reopenToken) {
                activeReopenTokenById.delete(id);
            }
        }
    }

    async function release(
        { disposition, id, leaseId }: ReleasePreparedAudioBufferInput,
        runStoragePhase: RunPreparedAudioStoragePhase
    ) {
        let admittedProjectEpoch: number | undefined;
        let admittedReservationEpoch: number | undefined;
        let admittedPreparedRuntimeOwner: Extract<RuntimeOwner, { kind: 'prepared' }> | undefined;
        let admittedRuntimeToken: number | undefined;
        let admittedPersistenceRevisions: ReadonlySet<string> = new Set();
        let generation: number | undefined;
        let mutationSettlement: PreparedMutationSettlement | undefined;
        let promotionRevision: string | undefined;
        let recoveryRevision: string | undefined;
        let promotionSettlement: PromotionSettlement | undefined;
        let discardCommitted = false;
        let discardedPersistenceRevision: string | undefined;
        let discardRecoveryAttempted = false;
        let promotionCommitted = false;
        let trackedTransaction: PreparedTransaction | undefined;
        try {
            const invalidIdentity = preparedIdentityFailure(id, leaseId);
            if (invalidIdentity) {
                return { status: 'failed' as const, reason: invalidIdentity };
            }
            if (
                (disposition === 'discard' && hasProjectReservation(id)) ||
                (disposition === 'project-owned' && hasPromotionBlockingProjectReservation(id))
            ) {
                return { status: 'failed' as const, reason: 'Prepared audio buffer ID is reserved by the project.' };
            }
            if (disposition === 'project-owned' && !isRuntimeSlotAvailable(id, leaseId)) {
                return { status: 'failed' as const, reason: 'Prepared audio buffer ID is already occupied.' };
            }
            if (disposition === 'discard' && runtimeOwnerById.get(id)?.kind === 'ordinary') {
                return { status: 'mismatched' as const };
            }

            mutationSettlement = beginMutationSettlement(id);
            if (disposition === 'discard') {
                beginDiscardAttempt(id);
            }
            admittedProjectEpoch = projectEpoch;
            admittedReservationEpoch = projectReservationEpochById.get(id);
            const admittedRuntimeOwner = runtimeOwnerById.get(id);
            admittedRuntimeToken = admittedRuntimeOwner?.token;
            admittedPreparedRuntimeOwner =
                admittedRuntimeOwner?.kind === 'prepared' && admittedRuntimeOwner.leaseId === leaseId
                    ? admittedRuntimeOwner
                    : undefined;
            // Release claims the next durable generation before the queued persist settles. Carry only that
            // admitted lease's exact commit tokens across the handoff so its own row remains promotable.
            admittedPersistenceRevisions = captureActivePersistenceRevisions(id, leaseId);
            promotionRevision = crypto.randomUUID();
            recoveryRevision = crypto.randomUUID();
            promotionSettlement = disposition === 'project-owned' ? beginPromotionSettlement(id) : undefined;
            const publicationAuthority = host.capturePcmPublicationAuthority(id);
            generation = host.claimDurableMutation(id);
            const primary = await runStoragePhase(async () => {
                const database = await host.openDatabase();
                const transaction = database.transaction(
                    disposition === 'discard'
                        ? [host.bufferStoreName, host.metadataStoreName, host.recoveryStoreName]
                        : [host.bufferStoreName, host.metadataStoreName],
                    'readwrite'
                );
                if (disposition === 'project-owned') {
                    trackedTransaction = transactions.track(id, 'promotion', transaction);
                } else {
                    trackedTransaction = transactions.track(id, 'discard', transaction);
                }
                const bufferStore = transaction.objectStore(host.bufferStoreName);
                const metadataStore = transaction.objectStore(host.metadataStoreName);
                const [data, metadata] = await Promise.all([
                    awaitPreparedRequest(bufferStore.get(id) as IDBRequest<PreparedSerializedAudioBuffer | undefined>),
                    awaitPreparedRequest(metadataStore.get(id) as IDBRequest<PreparedAudioBufferMetadata | undefined>),
                ]);
                if (
                    disposition === 'discard' &&
                    isDiscardSuperseded(id, admittedProjectEpoch!, admittedReservationEpoch)
                ) {
                    await abortPreparedTransaction(transaction);
                }
                if (!data || !metadata) {
                    await awaitPreparedTransaction(transaction);
                    if (!data && !metadata) {
                        evictPreparedRuntimeIfOwned(id, leaseId);
                    }
                    return { status: 'missing' as const };
                }
                let owner = readPreparedOwner(metadata);
                if (owner === 'invalid') {
                    await awaitPreparedTransaction(transaction);
                    return { status: 'failed' as const, reason: 'Prepared audio ownership metadata is invalid.' };
                }
                if (!owner || owner.leaseId !== leaseId) {
                    await awaitPreparedTransaction(transaction);
                    return { status: 'mismatched' as const };
                }
                if (!isValidPreparedAudioBufferPair(data, metadata)) {
                    await awaitPreparedTransaction(transaction);
                    return { status: 'failed' as const, reason: 'Prepared audio PCM metadata is invalid.' };
                }
                if (
                    disposition === 'project-owned' &&
                    !isPromotionCurrent(id, leaseId, admittedProjectEpoch!, admittedRuntimeToken)
                ) {
                    await abortPreparedTransaction(transaction);
                    return { status: 'failed' as const, reason: 'Prepared audio promotion was superseded.' };
                }
                const acceptsCommittedPersistence =
                    owner.persistenceRevision !== undefined &&
                    admittedPersistenceRevisions.has(owner.persistenceRevision) &&
                    publicationAuthority.isCurrent();
                if (!acceptsCommittedPersistence && !publicationAuthority.acceptsRead(owner.persistenceRevision)) {
                    await awaitPreparedTransaction(transaction);
                    return { status: 'mismatched' as const };
                }
                const publicationOrigin = acceptsCommittedPersistence ? 'commit' : 'read';
                const invalidationWitness: PreparedPcmInvalidationWitness = acceptsCommittedPersistence
                    ? { kind: 'committed', persistenceRevision: owner.persistenceRevision }
                    : { kind: 'read', persistenceRevision: owner.persistenceRevision };
                if (
                    admittedPreparedRuntimeOwner !== undefined &&
                    admittedPreparedRuntimeOwner.persistenceRevision !== owner.persistenceRevision
                ) {
                    await awaitPreparedTransaction(transaction);
                    return { status: 'mismatched' as const };
                }
                if (!host.isDurableMutationCurrent(id, generation!)) {
                    await abortPreparedTransaction(transaction);
                    return { kind: 'reconcile' as const };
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
                    const runtimeOwner = runtimeOwnerById.get(id);
                    if (runtimeOwner?.kind === 'ordinary') {
                        await awaitPreparedTransaction(transaction);
                        return { status: 'mismatched' as const };
                    }
                }
                if (owner.status === 'project-owned') {
                    await awaitPreparedTransaction(transaction);
                    if (
                        disposition === 'project-owned' &&
                        !isPromotionCurrent(id, leaseId, admittedProjectEpoch!, admittedRuntimeToken)
                    ) {
                        return { status: 'failed' as const, reason: 'Prepared audio promotion was superseded.' };
                    }
                    if (
                        disposition === 'project-owned' &&
                        runtimeOwnerById.get(id) === undefined &&
                        !host.hasRuntime(id)
                    ) {
                        if (
                            !publishPreparedRuntime(
                                publicationAuthority,
                                id,
                                leaseId,
                                'project-owned',
                                host.createRuntimeBuffer(data),
                                metadata.lastAccessed,
                                owner.persistenceRevision!,
                                publicationOrigin
                            )
                        ) {
                            return { status: 'failed' as const, reason: 'Prepared audio promotion was superseded.' };
                        }
                    }
                    return { status: 'already-settled' as const, disposition: 'project-owned' as const };
                }
                if (disposition === 'project-owned') {
                    if (!isRuntimeSlotAvailable(id, leaseId)) {
                        await abortPreparedTransaction(transaction);
                    }
                    const admittedRuntimeOwner = runtimeOwnerById.get(id);
                    const reconstructedBuffer =
                        admittedRuntimeOwner === undefined && !host.hasRuntime(id)
                            ? host.createRuntimeBuffer(data)
                            : undefined;
                    metadataStore.put(
                        {
                            ...metadata,
                            preparedOwner: promotedOwner(owner, promotionRevision!),
                        } satisfies PreparedAudioBufferMetadata,
                        id
                    );
                    await awaitPreparedTransaction(transaction);
                    promotionCommitted = true;
                    if (!isPromotionCurrent(id, leaseId, admittedProjectEpoch!, admittedRuntimeToken)) {
                        return { kind: 'reconcile' as const };
                    }
                    const finalized = await finalizePromotionIfExact(id, leaseId, promotionRevision!);
                    if (!finalized) {
                        return {
                            status: 'failed' as const,
                            reason: 'Prepared audio promotion could not be finalized.',
                        };
                    }
                    if (isPromotionCurrent(id, leaseId, admittedProjectEpoch!, admittedRuntimeToken)) {
                        const runtimeOwner = runtimeOwnerById.get(id);
                        if (runtimeOwner?.kind === 'prepared' && runtimeOwner.leaseId === leaseId) {
                            runtimeOwnerById.set(id, {
                                kind: 'prepared',
                                leaseId,
                                persistenceRevision: owner.persistenceRevision,
                                status: 'project-owned',
                                token: nextToken(),
                            });
                        } else if (
                            runtimeOwner === undefined &&
                            reconstructedBuffer !== undefined &&
                            !host.hasRuntime(id)
                        ) {
                            if (
                                !publishPreparedRuntime(
                                    publicationAuthority,
                                    id,
                                    leaseId,
                                    'project-owned',
                                    reconstructedBuffer,
                                    metadata.lastAccessed,
                                    owner.persistenceRevision!,
                                    publicationOrigin
                                )
                            ) {
                                return {
                                    status: 'failed' as const,
                                    reason: 'Prepared audio promotion was superseded.',
                                };
                            }
                        }
                    }
                    return { status: 'released' as const, disposition: 'project-owned' as const };
                }
                if (
                    isDiscardSuperseded(id, admittedProjectEpoch!, admittedReservationEpoch) ||
                    !host.isDurableMutationCurrent(id, generation!) ||
                    !publicationAuthority.invalidate(invalidationWitness)
                ) {
                    await abortRejectedPreparedTransition(transaction);
                    return { status: 'failed' as const, reason: 'Prepared audio discard was superseded.' };
                }
                discardedPersistenceRevision = owner.persistenceRevision ?? crypto.randomUUID();
                const recoveryMetadata: PreparedAudioBufferMetadata =
                    owner.persistenceRevision === undefined
                        ? {
                              ...metadata,
                              preparedOwner: { ...owner, persistenceRevision: discardedPersistenceRevision },
                          }
                        : metadata;
                stagePreparedRecovery(
                    transaction.objectStore(host.recoveryStoreName),
                    id,
                    recoveryRevision!,
                    'discard',
                    data,
                    recoveryMetadata
                );
                bufferStore.delete(id);
                metadataStore.delete(id);
                await awaitPreparedTransaction(transaction);
                discardCommitted = true;
                if (!host.isDurableMutationCurrent(id, generation!)) {
                    return { kind: 'reconcile' as const };
                }
                if (isDiscardSuperseded(id, admittedProjectEpoch!, admittedReservationEpoch)) {
                    discardRecoveryAttempted = true;
                    try {
                        await restorePreparedRecoveryIfExact(id, recoveryRevision!);
                    } catch (reconciliationError) {
                        return { status: 'failed' as const, reason: failureReason(reconciliationError) };
                    }
                    return {
                        status: 'failed' as const,
                        reason: 'Prepared audio buffer ID is reserved by the project.',
                    };
                }
                const recoveryCleanup = await deletePreparedRecoveryIfExact(
                    id,
                    recoveryRevision!,
                    discardedPersistenceRevision
                );
                if (
                    recoveryCleanup !== 'deleted' &&
                    isDiscardSuperseded(id, admittedProjectEpoch!, admittedReservationEpoch)
                ) {
                    await restorePreparedRecoveryIfExact(id, recoveryRevision!);
                    return {
                        status: 'failed' as const,
                        reason: 'Prepared audio buffer ID is reserved by the project.',
                    };
                }
                if (recoveryCleanup === 'superseded') {
                    return { status: 'failed' as const, reason: 'Prepared audio discard was superseded.' };
                }
                if (recoveryCleanup !== 'deleted') {
                    return { status: 'failed' as const, reason: 'Prepared audio discard recovery cleanup failed.' };
                }
                evictPreparedRuntimeIfOwned(id, leaseId, admittedRuntimeToken);
                return { status: 'released' as const, disposition: 'discarded' as const };
            });
            if (!('kind' in primary)) {
                return primary;
            }

            await persistenceAttempts.waitForSuperseding(id, generation);
            await waitForLaterMutationSettlements(id, mutationSettlement.sequence);
            for (;;) {
                const sequenceWitness = captureMutationSequence(id);
                const current = await runStoragePhase(async () => {
                    if (disposition === 'project-owned' && promotionCommitted) {
                        const rolledBack = await rollbackPromotionIfExact(id, leaseId, promotionRevision!);
                        return isMutationSequenceCurrent(id, sequenceWitness) ? rolledBack : 'retry';
                    }
                    if (
                        disposition === 'discard' &&
                        discardCommitted &&
                        recoveryRevision !== undefined &&
                        discardedPersistenceRevision !== undefined
                    ) {
                        const cleanup = await deletePreparedRecoveryIfExact(
                            id,
                            recoveryRevision,
                            discardedPersistenceRevision
                        );
                        return isMutationSequenceCurrent(id, sequenceWitness) ? cleanup : 'retry';
                    }
                    const owner = await readDurableOwner(id);
                    return isMutationSequenceCurrent(id, sequenceWitness) ? owner : 'retry';
                });
                if (current === 'retry') {
                    await waitForLaterMutationSettlements(id, mutationSettlement.sequence);
                    continue;
                }
                if (disposition === 'discard' && current === 'deleted') {
                    evictPreparedRuntimeIfOwned(id, leaseId, admittedRuntimeToken);
                    return { status: 'released' as const, disposition: 'discarded' as const };
                }
                return {
                    status: 'failed' as const,
                    reason:
                        disposition === 'discard'
                            ? 'Prepared audio discard was superseded.'
                            : 'Prepared audio promotion was superseded.',
                };
            }
        } catch (error) {
            if (error instanceof PreparedAudioStoragePhaseUnavailableError) {
                throw error.cause;
            }
            if (
                admittedProjectEpoch !== undefined &&
                disposition === 'discard' &&
                isDiscardSuperseded(id, admittedProjectEpoch, admittedReservationEpoch)
            ) {
                if (discardCommitted && !discardRecoveryAttempted) {
                    try {
                        await runStoragePhase(() => restorePreparedRecoveryIfExact(id, recoveryRevision!));
                    } catch (reconciliationError) {
                        return { status: 'failed' as const, reason: failureReason(reconciliationError) };
                    }
                }
                return { status: 'failed' as const, reason: 'Prepared audio buffer ID is reserved by the project.' };
            }
            if (
                disposition === 'project-owned' &&
                admittedProjectEpoch !== undefined &&
                !isPromotionCurrent(id, leaseId, admittedProjectEpoch, admittedRuntimeToken)
            ) {
                if (promotionCommitted) {
                    try {
                        await runStoragePhase(() => rollbackPromotionIfExact(id, leaseId, promotionRevision!));
                    } catch {
                        // The typed failure remains authoritative; durable recovery can retry.
                    }
                }
                return { status: 'failed' as const, reason: 'Prepared audio promotion was superseded.' };
            }
            if (disposition === 'project-owned' && !isRuntimeSlotAvailable(id, leaseId)) {
                return { status: 'failed' as const, reason: 'Prepared audio buffer ID is already occupied.' };
            }
            return { status: 'failed' as const, reason: failureReason(error) };
        } finally {
            transactions.untrack(id, trackedTransaction);
            if (disposition === 'discard' && mutationSettlement !== undefined) {
                finishDiscardAttempt(id);
            }
            finishPromotionSettlement(id, promotionSettlement);
            if (generation !== undefined) {
                host.finishDurableMutation(id, generation);
            }
            finishMutationSettlement(id, mutationSettlement);
        }
    }

    function captureTemporaryPublications(ids?: readonly string[]): Map<string, TemporaryPublicationSnapshot> {
        const captures = new Map<string, TemporaryPublicationSnapshot>();
        for (const [id, owner] of runtimeOwnerById) {
            if (owner.kind === 'prepared' && owner.status === 'temporary' && (ids === undefined || ids.includes(id))) {
                captures.set(id, { leaseId: owner.leaseId, projectEpoch, token: owner.token });
            }
        }
        return captures;
    }

    function evictCapturedTemporaryPublication(id: string, capture: TemporaryPublicationSnapshot): boolean {
        const owner = runtimeOwnerById.get(id);
        if (
            projectEpoch !== capture.projectEpoch ||
            owner?.kind !== 'prepared' ||
            owner.status !== 'temporary' ||
            owner.leaseId !== capture.leaseId ||
            owner.token !== capture.token
        ) {
            return false;
        }
        evictPreparedRuntimeIfOwned(id, capture.leaseId);
        return true;
    }

    function shouldSuppressNonLeaseRead(
        id: string,
        durableOwner: PreparedAudioBufferOwner | null | 'invalid'
    ): boolean {
        if (durableOwner === 'invalid') {
            return true;
        }
        if (host.hasRuntime(id)) {
            const runtimeOwner = runtimeOwnerById.get(id);
            if (
                runtimeOwner?.kind === 'ordinary' ||
                (runtimeOwner?.kind === 'prepared' && runtimeOwner.status === 'project-owned')
            ) {
                return false;
            }
            if (runtimeOwner?.kind === 'prepared' && runtimeOwner.status === 'temporary') {
                return true;
            }
        }
        return (
            durableOwner?.status === 'temporary' ||
            (durableOwner !== null && requiresPromotionReconciliation(durableOwner))
        );
    }

    async function collectRecoveries({ maxSizeBytes, staleBeforeMs }: CollectPreparedAudioBufferRecoveriesInput) {
        const database = await host.openDatabase();
        const presenceTransaction = database.transaction(host.recoveryStoreName, 'readonly');
        const recoveryKeys = await awaitPreparedRequest(
            presenceTransaction.objectStore(host.recoveryStoreName).getAllKeys()
        );
        await awaitPreparedTransaction(presenceTransaction);
        if (recoveryKeys.length === 0) {
            return { status: 'collected' as const, count: 0, remainingBytes: 0 };
        }
        const transaction = database.transaction(host.recoveryStoreName, 'readwrite');
        const recoveryStore = transaction.objectStore(host.recoveryStoreName);
        const [values, keys] = await Promise.all([
            awaitPreparedRequest(recoveryStore.getAll() as IDBRequest<unknown[]>),
            awaitPreparedRequest(recoveryStore.getAllKeys()),
        ]);
        const tracked: Array<{ id: string; transaction: PreparedTransaction }> = [];
        const entries = keys.flatMap((key, index) => {
            const value = values[index];
            if (key === PREPARED_AUDIO_RECOVERY_MIGRATION_MARKER_KEY) {
                return [];
            }
            const candidate =
                value !== null && typeof value === 'object' && !Array.isArray(value)
                    ? (value as Record<string, unknown>)
                    : undefined;
            const recovery = readPreparedAudioRecoveryRecord(value);
            const id = typeof key === 'string' && key.trim().length > 0 ? key : undefined;
            const stagedAtMs =
                typeof candidate?.stagedAtMs === 'number' && Number.isFinite(candidate.stagedAtMs)
                    ? candidate.stagedAtMs
                    : Number.NEGATIVE_INFINITY;
            const valid = id !== undefined && recovery !== null && recovery.id === id;
            if (id !== undefined) {
                tracked.push({ id, transaction: transactions.track(id, 'recovery-cleanup', transaction) });
            }
            return [
                {
                    id,
                    admittedReservationEpoch: id === undefined ? undefined : projectReservationEpochById.get(id),
                    key,
                    protected:
                        id !== undefined &&
                        (hasProjectCollectionReservation(id) ||
                            activeDiscardCountById.has(id) ||
                            persistenceAttempts.hasActiveLeases(id)),
                    sizeInBytes: estimateStoredRecoveryBytes(value),
                    stagedAtMs,
                    valid,
                    value,
                },
            ];
        });
        let remainingBytes = entries.reduce((total, entry) => total + entry.sizeInBytes, 0);
        let deletedCount = 0;
        try {
            const deletions = new Set<IDBValidKey>();
            if (staleBeforeMs !== undefined) {
                for (const entry of entries) {
                    if (!entry.protected && (!entry.valid || entry.stagedAtMs < staleBeforeMs)) {
                        deletions.add(entry.key);
                    }
                }
            }
            if (maxSizeBytes !== undefined) {
                const candidates = entries
                    .filter((entry) => !entry.protected && !deletions.has(entry.key))
                    .sort((alpha, beta) => alpha.stagedAtMs - beta.stagedAtMs);
                const pendingDeletionBytes = entries
                    .filter((entry) => deletions.has(entry.key))
                    .reduce((total, entry) => total + entry.sizeInBytes, 0);
                let projectedBytes = remainingBytes - pendingDeletionBytes;
                for (const entry of candidates) {
                    if (projectedBytes <= maxSizeBytes) {
                        break;
                    }
                    deletions.add(entry.key);
                    projectedBytes -= entry.sizeInBytes;
                }
            }
            for (const entry of entries) {
                if (!deletions.has(entry.key)) {
                    continue;
                }
                recoveryStore.delete(entry.key);
                remainingBytes -= entry.sizeInBytes;
                deletedCount++;
            }
            await awaitPreparedTransaction(transaction);
            const atRisk = entries.filter(
                (entry) =>
                    deletions.has(entry.key) &&
                    entry.id !== undefined &&
                    (hasProjectCollectionReservation(entry.id) ||
                        projectReservationEpochById.get(entry.id) !== entry.admittedReservationEpoch)
            );
            if (atRisk.length > 0) {
                const reconciliation = database.transaction(host.recoveryStoreName, 'readwrite');
                const reconciliationStore = reconciliation.objectStore(host.recoveryStoreName);
                for (const entry of atRisk) {
                    const current = await awaitPreparedRequest(
                        reconciliationStore.get(entry.key) as IDBRequest<unknown>
                    );
                    if (current === undefined) {
                        reconciliationStore.put(entry.value, entry.key);
                        remainingBytes += entry.sizeInBytes;
                        deletedCount--;
                    } else {
                        remainingBytes += estimateStoredRecoveryBytes(current);
                    }
                }
                await awaitPreparedTransaction(reconciliation);
            }
            return { status: 'collected' as const, count: deletedCount, remainingBytes };
        } finally {
            for (const { id, transaction: trackedTransaction } of tracked) {
                transactions.untrack(id, trackedTransaction);
            }
        }
    }

    async function reclaimOrphans({ createdBeforeMs, liveLeaseIds }: ReclaimPreparedAudioBufferOrphansInput) {
        if (!Number.isFinite(createdBeforeMs)) {
            return { status: 'failed' as const, reason: 'Prepared audio orphan cutoff is invalid.' };
        }
        const liveLeases = new Set(liveLeaseIds);
        const trackedTransactions: Array<{ id: string; tracked: PreparedTransaction }> = [];
        try {
            const database = await host.openDatabase();
            const transaction = database.transaction(
                [host.bufferStoreName, host.metadataStoreName, host.recoveryStoreName],
                'readwrite'
            );
            const bufferStore = transaction.objectStore(host.bufferStoreName);
            const metadataStore = transaction.objectStore(host.metadataStoreName);
            const recoveryStore = transaction.objectStore(host.recoveryStoreName);
            const [metadataRows, keys] = await Promise.all([
                awaitPreparedRequest(metadataStore.getAll() as IDBRequest<PreparedAudioBufferMetadata[]>),
                awaitPreparedRequest(metadataStore.getAllKeys()),
            ]);
            const reclaimed: Array<{
                admittedReservationEpoch?: number;
                id: string;
                leaseId: string;
                persistenceRevision: string;
                recoveryRevision: string;
            }> = [];
            for (let index = 0; index < keys.length; index++) {
                const id = keys[index];
                const owner = readPreparedOwner(metadataRows[index]);
                if (
                    typeof id !== 'string' ||
                    owner === 'invalid' ||
                    (owner?.status !== 'temporary' && !(owner !== null && requiresPromotionReconciliation(owner))) ||
                    owner.createdAtMs === undefined ||
                    owner.createdAtMs >= createdBeforeMs ||
                    liveLeases.has(owner.leaseId) ||
                    hasProjectCollectionReservation(id) ||
                    runtimeOwnerById.has(id)
                ) {
                    continue;
                }
                trackedTransactions.push({
                    id,
                    tracked: transactions.track(id, 'reclamation', transaction),
                });
                const data = await awaitPreparedRequest(
                    bufferStore.get(id) as IDBRequest<PreparedSerializedAudioBuffer | undefined>
                );
                const metadata = metadataRows[index];
                if (!data || !metadata || !isValidPreparedAudioBufferPair(data, metadata)) {
                    continue;
                }
                const recoveryRevision = crypto.randomUUID();
                const persistenceRevision = owner.persistenceRevision ?? crypto.randomUUID();
                const recoveryMetadata: PreparedAudioBufferMetadata =
                    owner.persistenceRevision === undefined
                        ? { ...metadata, preparedOwner: { ...owner, persistenceRevision } }
                        : metadata;
                stagePreparedRecovery(recoveryStore, id, recoveryRevision, 'reclamation', data, recoveryMetadata);
                bufferStore.delete(id);
                metadataStore.delete(id);
                reclaimed.push({
                    admittedReservationEpoch: projectReservationEpochById.get(id),
                    id,
                    leaseId: owner.leaseId,
                    persistenceRevision,
                    recoveryRevision,
                });
            }
            await awaitPreparedTransaction(transaction);
            let reclaimedCount = 0;
            for (const { admittedReservationEpoch, id, leaseId, persistenceRevision, recoveryRevision } of reclaimed) {
                if (
                    hasProjectCollectionReservation(id) ||
                    projectReservationEpochById.get(id) !== admittedReservationEpoch
                ) {
                    await restorePreparedRecoveryIfExact(id, recoveryRevision);
                    continue;
                }
                const recoveryCleanup = await deletePreparedRecoveryIfExact(id, recoveryRevision, persistenceRevision);
                if (recoveryCleanup !== 'deleted') {
                    if (hasProjectCollectionReservation(id)) {
                        await restorePreparedRecoveryIfExact(id, recoveryRevision);
                    }
                    continue;
                }
                evictPreparedRuntimeIfOwned(id, leaseId);
                reclaimedCount++;
            }
            return { status: 'reclaimed' as const, count: reclaimedCount };
        } catch (error) {
            return { status: 'failed' as const, reason: failureReason(error) };
        } finally {
            for (const { id, tracked } of trackedTransactions) {
                transactions.untrack(id, tracked);
            }
        }
    }

    return {
        beginProjectDurabilityReservations,
        beginProjectTransition,
        beginProjectReservations,
        captureProjectDurabilityWitness,
        captureProjectRecoveryRevisions,
        captureTemporaryPublications,
        collectRecoveries,
        evictCapturedTemporaryPublication,
        persist,
        readPreparedOwner,
        recoverCapturedProjectReservations,
        recoverProjectReservations,
        reclaimOrphans,
        recordOrdinaryRuntimeMutation,
        recordProjectReservations,
        recordRuntimeVacated,
        release,
        reopen,
        shouldSuppressNonLeaseRead,
        isProjectDurabilityWitnessCurrent,
        hasProjectCollectionReservation,
        hasProjectReservation,
        hasPendingProjectDurabilitySettlements,
        waitForProjectDurabilityWitness,
    };
}
