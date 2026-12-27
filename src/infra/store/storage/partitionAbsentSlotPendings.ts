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
    readonly missingJson: string;
    readonly slotWasPresent: boolean;
};

export type AbsentSlotRevisionStateInput = {
    readonly slotWasPresent: boolean;
    readonly pendingCount: number;
    readonly maxSupersededClaimedRevision: number;
    readonly committedCacheRevision: number;
    readonly committedSetRevision: number;
    readonly nextRevision: number;
};

export type AbsentSlotRevisionState = {
    readonly committedCacheRevision: number;
    readonly committedSetRevision: number;
    readonly nextRevision: number;
};

export type SelectAbsentSlotPendingsInput<TPending extends AbsentSlotPendingCandidate> = AbsentSlotPartitionCriteria & {
    readonly pendingWrites: Iterable<TPending>;
};

export type SettleAbsentSlotPendingsInput<TPending extends AbsentSlotPendingCandidate> =
    SelectAbsentSlotPendingsInput<TPending> & {
        readonly releasePendingWrite: (pending: TPending) => boolean;
    };

function hasMissingAbsentAuthorityPrecondition(pending: AbsentSlotPendingCandidate, slotWasPresent: boolean): boolean {
    return (
        !pending.authoredWithDocumentAuthority ||
        slotWasPresent ||
        pending.baseDocumentPresence === undefined ||
        pending.baseDocumentPresence.slot !== undefined ||
        pending.value === null
    );
}

function isSupersededOnAbsentHydrate(
    input: AbsentSlotPartitionCriteria & { readonly pending: AbsentSlotPendingCandidate }
): boolean {
    const { pending, committedSetRevision, hydrateEntryRevision, missingJson, slotWasPresent } = input;
    if (pending.scoped || pending.metadata !== null) {
        return false;
    }
    if (pending.revision < committedSetRevision) {
        return true;
    }
    if (pending.revision > hydrateEntryRevision) {
        return pending.value === null;
    }
    if (hasMissingAbsentAuthorityPrecondition(pending, slotWasPresent)) {
        return true;
    }
    if (pending.claimedExecution !== null) {
        return false;
    }
    return JSON.stringify(pending.value) !== missingJson;
}

function collectAbsentSlotPendings<TPending extends AbsentSlotPendingCandidate>(
    input: SelectAbsentSlotPendingsInput<TPending>,
    onSuperseded?: (pending: TPending) => void
): TPending[] {
    const { pendingWrites, committedSetRevision, hydrateEntryRevision, missingJson, slotWasPresent } = input;
    const active: TPending[] = [];
    for (const pending of Array.from(pendingWrites)) {
        if (
            isSupersededOnAbsentHydrate({
                pending,
                committedSetRevision,
                hydrateEntryRevision,
                missingJson,
                slotWasPresent,
            })
        ) {
            onSuperseded?.(pending);
        } else if (pending.claimedExecution === null) {
            active.push(pending);
        }
    }
    active.sort((left, right) => left.revision - right.revision);
    return active;
}

export function selectActivePendingsOnAbsentHydrate<TPending extends AbsentSlotPendingCandidate>(
    input: SelectAbsentSlotPendingsInput<TPending>
): TPending[] {
    return collectAbsentSlotPendings(input);
}

export function settleSupersededPendingsOnAbsentHydrate<TPending extends AbsentSlotPendingCandidate>(
    input: SettleAbsentSlotPendingsInput<TPending>
): { activePendings: TPending[]; releasedSuperseded: boolean; maxSupersededClaimedRevision: number } {
    let releasedSuperseded = false;
    let maxSupersededClaimedRevision = 0;
    const activePendings = collectAbsentSlotPendings(input, (pending) => {
        if (pending.claimedExecution !== null) {
            maxSupersededClaimedRevision = Math.max(maxSupersededClaimedRevision, pending.revision);
            return;
        }
        if (input.releasePendingWrite(pending)) {
            releasedSuperseded = true;
        }
    });
    return { activePendings, releasedSuperseded, maxSupersededClaimedRevision };
}

export function computeAbsentSlotRevisionState(input: AbsentSlotRevisionStateInput): AbsentSlotRevisionState {
    const {
        slotWasPresent,
        pendingCount,
        maxSupersededClaimedRevision,
        committedCacheRevision,
        committedSetRevision,
        nextRevision,
    } = input;
    if (slotWasPresent || pendingCount === 0) {
        const authorityRevision = nextRevision + 1;
        return {
            committedCacheRevision: authorityRevision,
            committedSetRevision: authorityRevision,
            nextRevision: authorityRevision,
        };
    }
    if (maxSupersededClaimedRevision > 0) {
        const nextCommittedSet = Math.max(committedSetRevision, maxSupersededClaimedRevision + 1);
        return {
            committedCacheRevision: Math.max(committedCacheRevision, maxSupersededClaimedRevision),
            committedSetRevision: nextCommittedSet,
            nextRevision: Math.max(nextRevision, nextCommittedSet),
        };
    }
    return { committedCacheRevision, committedSetRevision, nextRevision };
}
