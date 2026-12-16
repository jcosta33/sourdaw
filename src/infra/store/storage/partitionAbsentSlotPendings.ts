import { type CrdtSlotPresence } from './reconcileCrdtSlot';

export type AbsentSlotPendingCandidate = {
    readonly authoredWithDocumentAuthority: boolean;
    readonly baseDocumentPresence: CrdtSlotPresence | undefined;
    readonly claimedExecution: unknown;
    readonly metadata: unknown;
    readonly revision: number;
    readonly scoped: boolean;
    readonly value: unknown;
};

type AbsentSlotPartitionCriteria = {
    readonly committedSetRevision: number;
    readonly hydrateEntryRevision: number;
    readonly slotWasPresent: boolean;
};

export type SelectAbsentSlotPendingsInput<TPending extends AbsentSlotPendingCandidate> = AbsentSlotPartitionCriteria & {
    readonly pendingWrites: Iterable<TPending>;
};

export type SettleAbsentSlotPendingsInput<TPending extends AbsentSlotPendingCandidate> =
    SelectAbsentSlotPendingsInput<TPending> & {
        readonly releasePendingWrite: (pending: TPending) => boolean;
    };

function isSupersededOnAbsentHydrate(
    input: AbsentSlotPartitionCriteria & { readonly pending: AbsentSlotPendingCandidate }
): boolean {
    const { pending, committedSetRevision, hydrateEntryRevision, slotWasPresent } = input;
    if (pending.scoped || pending.metadata !== null) {
        return false;
    }
    if (pending.revision < committedSetRevision) {
        return true;
    }
    if (pending.revision > hydrateEntryRevision) {
        return pending.value === null;
    }
    return (
        !pending.authoredWithDocumentAuthority ||
        slotWasPresent ||
        pending.baseDocumentPresence === undefined ||
        pending.baseDocumentPresence.slot !== undefined ||
        pending.value === null
    );
}

export function selectActivePendingsOnAbsentHydrate<TPending extends AbsentSlotPendingCandidate>(
    input: SelectAbsentSlotPendingsInput<TPending>
): TPending[] {
    const { pendingWrites, committedSetRevision, hydrateEntryRevision, slotWasPresent } = input;
    const active: TPending[] = [];
    for (const pending of pendingWrites) {
        if (
            pending.claimedExecution === null &&
            !isSupersededOnAbsentHydrate({
                pending,
                committedSetRevision,
                hydrateEntryRevision,
                slotWasPresent,
            })
        ) {
            active.push(pending);
        }
    }
    active.sort((left, right) => left.revision - right.revision);
    return active;
}

export function settleSupersededPendingsOnAbsentHydrate<TPending extends AbsentSlotPendingCandidate>(
    input: SettleAbsentSlotPendingsInput<TPending>
): { activePendings: TPending[]; releasedSuperseded: boolean; maxSupersededClaimedRevision: number } {
    const { pendingWrites, committedSetRevision, hydrateEntryRevision, slotWasPresent, releasePendingWrite } = input;
    let releasedSuperseded = false;
    let maxSupersededClaimedRevision = 0;
    const activePendings: TPending[] = [];
    for (const pending of Array.from(pendingWrites)) {
        const superseded = isSupersededOnAbsentHydrate({
            pending,
            committedSetRevision,
            hydrateEntryRevision,
            slotWasPresent,
        });
        if (!superseded) {
            if (pending.claimedExecution === null) {
                activePendings.push(pending);
            }
            continue;
        }
        if (pending.claimedExecution !== null) {
            maxSupersededClaimedRevision = Math.max(maxSupersededClaimedRevision, pending.revision);
            continue;
        }
        if (releasePendingWrite(pending)) {
            releasedSuperseded = true;
        }
    }
    activePendings.sort((left, right) => left.revision - right.revision);
    return { activePendings, releasedSuperseded, maxSupersededClaimedRevision };
}
