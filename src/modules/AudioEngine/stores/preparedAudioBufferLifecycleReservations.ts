import {
    clearProjectReservationEpochIfIdle,
    evictPreparedRuntimeIfOwned,
    invalidateReopen,
    type PreparedAudioBufferLifecycleState,
} from './preparedAudioBufferLifecycleState';

import { type PreparedPersistenceWitness } from './preparedAudioBufferPersistenceAttempts';

export type ProjectDurabilityWitness = {
    ids: readonly string[];
    persistence: PreparedPersistenceWitness;
    projectEpoch: number;
    promotionSequenceById: ReadonlyMap<string, number>;
    promotionSettlements: readonly Promise<void>[];
};

export type ProjectDurabilityReservations = {
    isCurrent: () => boolean;
    release: () => void;
    strengthen: () => boolean;
};

export type ProjectReservations = {
    isCurrent: () => boolean;
    promote: () => void;
    release: () => void;
};

export type BeginProjectReservationsOptions = {
    blockPromotions?: boolean;
};

export function recordProjectReservations(state: PreparedAudioBufferLifecycleState, ids: readonly string[]): void {
    for (const id of new Set(ids)) {
        signalProjectReservation(state, id, true);
    }
    for (const id of state.projectReservationEpochById.keys()) {
        clearProjectReservationEpochIfIdle(state, id);
    }
}

export function signalProjectReservation(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    evictTemporaryRuntime: boolean
): void {
    state.projectReservationEpochById.set(id, (state.projectReservationEpochById.get(id) ?? 0) + 1);
    invalidateReopen(state, id);
    state.transactions.abort(id, 'discard');
    state.transactions.abort(id, 'persistence');
    state.transactions.abort(id, 'reclamation');
    state.transactions.abort(id, 'recovery-cleanup');
    state.transactions.abort(id, 'reconciliation');
    state.transactions.abort(id, 'reopen');
    const runtimeOwner = state.runtimeOwnerById.get(id);
    if (evictTemporaryRuntime && runtimeOwner?.kind === 'prepared' && runtimeOwner.status === 'temporary') {
        evictPreparedRuntimeIfOwned(state, id, runtimeOwner.leaseId);
    }
}

export function beginProjectReservations(
    state: PreparedAudioBufferLifecycleState,
    ids: readonly string[],
    { blockPromotions = false }: BeginProjectReservationsOptions = {}
): ProjectReservations {
    const reservedIds = [...new Set(ids)];
    const admittedProjectEpoch = state.projectEpoch;
    const reservationEpochById = new Map<string, number>();
    let active = true;
    for (const id of reservedIds) {
        state.provisionalProjectReservationCountById.set(
            id,
            (state.provisionalProjectReservationCountById.get(id) ?? 0) + 1
        );
        if (blockPromotions) {
            state.promotionBlockingReservationCountById.set(
                id,
                (state.promotionBlockingReservationCountById.get(id) ?? 0) + 1
            );
        }
        signalProjectReservation(state, id, false);
        reservationEpochById.set(id, state.projectReservationEpochById.get(id)!);
    }
    const finish = (): void => {
        if (!active) {
            return;
        }
        active = false;
        for (const id of reservedIds) {
            if (blockPromotions) {
                const remainingPromotionBlocks = (state.promotionBlockingReservationCountById.get(id) ?? 1) - 1;
                if (remainingPromotionBlocks > 0) {
                    state.promotionBlockingReservationCountById.set(id, remainingPromotionBlocks);
                } else {
                    state.promotionBlockingReservationCountById.delete(id);
                }
            }
            const remaining = (state.provisionalProjectReservationCountById.get(id) ?? 1) - 1;
            if (remaining > 0) {
                state.provisionalProjectReservationCountById.set(id, remaining);
            } else {
                state.provisionalProjectReservationCountById.delete(id);
            }
            clearProjectReservationEpochIfIdle(state, id);
        }
    };
    const isCurrent = (): boolean =>
        active &&
        state.projectEpoch === admittedProjectEpoch &&
        reservedIds.every(
            (id) =>
                state.provisionalProjectReservationCountById.has(id) &&
                state.projectReservationEpochById.get(id) === reservationEpochById.get(id)
        );
    return { isCurrent, promote: finish, release: finish };
}

export function beginProjectDurabilityReservations(
    state: PreparedAudioBufferLifecycleState,
    witness: ProjectDurabilityWitness
): ProjectDurabilityReservations {
    const reservedIds = [...witness.ids];
    const admittedProjectEpoch = witness.projectEpoch;
    const reservationEpochById = new Map<string, number>();
    let active = isProjectDurabilityWitnessCurrent(state, witness);
    let strengthened = false;
    if (active) {
        for (const id of reservedIds) {
            state.projectCollectionProtectionCountById.set(
                id,
                (state.projectCollectionProtectionCountById.get(id) ?? 0) + 1
            );
        }
    }
    const isCurrent = (): boolean => {
        if (
            !active ||
            state.projectEpoch !== admittedProjectEpoch ||
            !isProjectDurabilityWitnessCurrent(state, witness)
        ) {
            return false;
        }
        if (!strengthened) {
            return reservedIds.every((id) => state.projectCollectionProtectionCountById.has(id));
        }
        return reservedIds.every(
            (id) =>
                state.provisionalProjectReservationCountById.has(id) &&
                state.projectReservationEpochById.get(id) === reservationEpochById.get(id)
        );
    };
    const release = (): void => {
        if (!active) {
            return;
        }
        active = false;
        for (const id of reservedIds) {
            if (!strengthened) {
                const remainingProtection = (state.projectCollectionProtectionCountById.get(id) ?? 1) - 1;
                if (remainingProtection > 0) {
                    state.projectCollectionProtectionCountById.set(id, remainingProtection);
                } else {
                    state.projectCollectionProtectionCountById.delete(id);
                }
                continue;
            }
            const remainingPromotionBlocks = (state.promotionBlockingReservationCountById.get(id) ?? 1) - 1;
            if (remainingPromotionBlocks > 0) {
                state.promotionBlockingReservationCountById.set(id, remainingPromotionBlocks);
            } else {
                state.promotionBlockingReservationCountById.delete(id);
            }
            const remainingReservations = (state.provisionalProjectReservationCountById.get(id) ?? 1) - 1;
            if (remainingReservations > 0) {
                state.provisionalProjectReservationCountById.set(id, remainingReservations);
            } else {
                state.provisionalProjectReservationCountById.delete(id);
            }
            clearProjectReservationEpochIfIdle(state, id);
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
            state.provisionalProjectReservationCountById.set(
                id,
                (state.provisionalProjectReservationCountById.get(id) ?? 0) + 1
            );
            state.promotionBlockingReservationCountById.set(
                id,
                (state.promotionBlockingReservationCountById.get(id) ?? 0) + 1
            );
            signalProjectReservation(state, id, false);
            reservationEpochById.set(id, state.projectReservationEpochById.get(id)!);
        }
        strengthened = true;
        for (const id of reservedIds) {
            const remainingProtection = (state.projectCollectionProtectionCountById.get(id) ?? 1) - 1;
            if (remainingProtection > 0) {
                state.projectCollectionProtectionCountById.set(id, remainingProtection);
            } else {
                state.projectCollectionProtectionCountById.delete(id);
            }
        }
        return isCurrent();
    };
    return { isCurrent, release, strengthen };
}

export function captureProjectDurabilityWitness(
    state: PreparedAudioBufferLifecycleState,
    ids: readonly string[]
): ProjectDurabilityWitness {
    const uniqueIds = [...new Set(ids)];
    return {
        ids: uniqueIds,
        persistence: state.persistenceAttempts.capture(uniqueIds),
        projectEpoch: state.projectEpoch,
        promotionSequenceById: new Map(uniqueIds.map((id) => [id, state.promotionSequenceById.get(id) ?? 0] as const)),
        promotionSettlements: uniqueIds.flatMap((id) =>
            [...(state.activePromotionSettlementsById.get(id) ?? [])].map((settlement) => settlement.settled)
        ),
    };
}

export function isProjectDurabilityWitnessCurrent(
    state: PreparedAudioBufferLifecycleState,
    witness: ProjectDurabilityWitness
): boolean {
    return (
        state.projectEpoch === witness.projectEpoch &&
        state.persistenceAttempts.isCurrent(witness.persistence) &&
        witness.ids.every((id) => (state.promotionSequenceById.get(id) ?? 0) === witness.promotionSequenceById.get(id))
    );
}

export function hasPendingProjectDurabilitySettlements(witness: ProjectDurabilityWitness): boolean {
    return witness.persistence.settlements.length > 0 || witness.promotionSettlements.length > 0;
}

export async function waitForProjectDurabilityWitness(
    state: PreparedAudioBufferLifecycleState,
    witness: ProjectDurabilityWitness
): Promise<boolean> {
    await Promise.all([...witness.persistence.settlements, ...witness.promotionSettlements]);
    return isProjectDurabilityWitnessCurrent(state, witness);
}
