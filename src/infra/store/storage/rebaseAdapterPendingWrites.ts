import { projectPendingFlush } from './projectPendingFlush';
import { rebaseDurableFields } from './rebaseDurableFields';
import { type CrdtEntityIdentityByField, type CrdtSlotPresence } from './reconcileCrdtSlot';

import type { AutomergeStorageRebasePendingInput } from './types';

export type RebaseablePendingWrite<TData, TWriteMetadata> = {
    baseDocumentPresence: CrdtSlotPresence | undefined;
    baseValue: TData | null;
    flushBaseUnknown: boolean;
    metadata: TWriteMetadata | null;
    revision: number;
    scoped: boolean;
    value: TData | null;
    readonly write: {
        readonly commitOwner: object;
    };
};

export type PendingWriteRevisionFilter = {
    readonly claimedExecution: unknown;
    readonly scoped: boolean;
    readonly metadata: unknown;
    readonly revision: number;
};

type FieldRebaseSides<TData> = {
    readonly toDurable: (value: TData) => Partial<TData>;
    readonly pendingValue: TData & object;
    readonly authorityValue: TData & object;
};

export type RebaseAuthoritySnapshot<TData> =
    | {
          readonly kind: 'present';
          readonly authorityValue: TData | null;
          readonly rawValueCount: number;
          readonly document: Readonly<Record<string, unknown>> | undefined;
      }
    | {
          readonly kind: 'absent';
          readonly fallbackBaseValue: TData | null;
      };

type RebasePendingOverAuthorityInput<TData> = FieldRebaseSides<TData> & {
    readonly trustedBaseValue: TData | null;
    readonly sameValue: (left: unknown, right: unknown) => boolean;
};

export type RebaseAdapterPendingWritesInput<TData, TWriteMetadata> = {
    readonly key: string;
    readonly activePendings: readonly RebaseablePendingWrite<TData, TWriteMetadata>[];
    readonly authority: RebaseAuthoritySnapshot<TData>;
    readonly crdtEntityIdentity: CrdtEntityIdentityByField | undefined;
    readonly hasReplayableFlush: boolean;
    readonly toCrdt: ((value: TData) => Partial<TData>) | undefined;
    readonly sameDurableValue: (left: unknown, right: unknown) => boolean;
    readonly rebasePending:
        | ((
              input: AutomergeStorageRebasePendingInput<TData, TWriteMetadata, Readonly<Record<string, unknown>>>
          ) => TData | null)
        | undefined;
    readonly freezeMetadata: (metadata: TWriteMetadata) => TWriteMetadata;
    readonly guardInboundValue: (value: TData | null, purpose: 'baseline' | 'visible') => TData | null;
    readonly projectLocalState: (authorityValue: TData | null, localValue: TData | null) => TData | null;
    readonly captureDocumentPresence: () => CrdtSlotPresence | undefined;
    readonly allocateRevision: () => number;
    readonly trustProvenanceBaseOnReplay: boolean;
    readonly shouldAdvanceRevision: (pending: RebaseablePendingWrite<TData, TWriteMetadata>) => boolean;
    readonly isCurrentPending: (
        pending: RebaseablePendingWrite<TData, TWriteMetadata>,
        expectedRevision: number
    ) => boolean;
};

type RebaseAttemptResult<TData> = {
    readonly rebasedValue: TData | null;
    readonly fieldRebase: FieldRebaseSides<TData> | null;
    readonly reanchoredAuthority: boolean;
};

type PlannedPendingRebase<TData, TWriteMetadata> = {
    readonly pending: RebaseablePendingWrite<TData, TWriteMetadata>;
    readonly expectedRevision: number;
    readonly nextRevision: number | null;
};

function planPendingRebases<TData, TWriteMetadata>(
    context: RebaseAdapterPendingWritesInput<TData, TWriteMetadata>
): PlannedPendingRebase<TData, TWriteMetadata>[] {
    const plans: PlannedPendingRebase<TData, TWriteMetadata>[] = [];
    for (const pending of context.activePendings) {
        const expectedRevision = pending.revision;
        if (!context.isCurrentPending(pending, expectedRevision)) {
            continue;
        }
        plans.push({
            pending,
            expectedRevision,
            nextRevision: context.shouldAdvanceRevision(pending) ? context.allocateRevision() : null,
        });
    }
    return plans;
}

export function isSupersededUnscopedPending(
    pending: PendingWriteRevisionFilter,
    committedSetRevision: number
): boolean {
    return !pending.scoped && pending.metadata === null && pending.revision < committedSetRevision;
}

export function selectActivePendingWrites<TPending extends PendingWriteRevisionFilter>(
    pendingWrites: Iterable<TPending>,
    committedSetRevision: number
): TPending[] {
    const activePendings: TPending[] = [];
    for (const pending of pendingWrites) {
        if (pending.claimedExecution !== null) {
            continue;
        }
        if (!isSupersededUnscopedPending(pending, committedSetRevision)) {
            activePendings.push(pending);
        }
    }
    activePendings.sort((left, right) => left.revision - right.revision);
    return activePendings;
}

function rebasePendingOverAuthority<TData>(input: RebasePendingOverAuthorityInput<TData>): TData {
    const { toDurable, pendingValue, trustedBaseValue, authorityValue, sameValue } = input;
    if (trustedBaseValue === null) {
        return { ...pendingValue, ...authorityValue };
    }
    return {
        ...pendingValue,
        ...authorityValue,
        ...rebaseDurableFields({
            base: toDurable(trustedBaseValue),
            pending: toDurable(pendingValue),
            authority: toDurable(authorityValue),
            sameValue,
        }),
    };
}

function isNonNullObject<TData>(value: TData | null): value is TData & object {
    return typeof value === 'object' && value !== null;
}

/** The guarded merge, or null when the guard changed a durable field of it. */
function guardMergeUnchanged<TData>(input: {
    readonly toDurable: FieldRebaseSides<TData>['toDurable'];
    readonly merged: TData | null;
    readonly guardInboundValue: (value: TData | null, purpose: 'baseline' | 'visible') => TData | null;
    readonly sameDurableValue: (left: unknown, right: unknown) => boolean;
}): TData | null {
    const { toDurable, merged, guardInboundValue, sameDurableValue } = input;
    const guardedValue = guardInboundValue(merged, 'visible');
    if (merged === null || guardedValue === null || !sameDurableValue(toDurable(guardedValue), toDurable(merged))) {
        return null;
    }
    return guardedValue;
}

function guardFieldRebase<TData>(input: {
    readonly sides: FieldRebaseSides<TData>;
    readonly rebasedValue: TData | null;
    readonly guardInboundValue: (value: TData | null, purpose: 'baseline' | 'visible') => TData | null;
    readonly sameDurableValue: (left: unknown, right: unknown) => boolean;
}): TData | null {
    const { sides, rebasedValue, guardInboundValue, sameDurableValue } = input;
    const { toDurable, pendingValue, authorityValue } = sides;
    return (
        guardMergeUnchanged({ toDurable, merged: rebasedValue, guardInboundValue, sameDurableValue }) ??
        guardInboundValue({ ...pendingValue, ...authorityValue }, 'visible')
    );
}

function computeFieldRebase<TData, TWriteMetadata>(input: {
    readonly pending: RebaseablePendingWrite<TData, TWriteMetadata>;
    readonly pendingObject: TData & object;
    readonly authorityObject: TData & object;
    readonly rawValueCount: number;
    readonly context: RebaseAdapterPendingWritesInput<TData, TWriteMetadata>;
}): RebaseAttemptResult<TData> {
    const { pending, pendingObject, authorityObject, rawValueCount, context } = input;
    const toDurable = context.toCrdt ?? ((value: TData): Partial<TData> => value);
    const sides: FieldRebaseSides<TData> = {
        toDurable,
        pendingValue: pendingObject,
        authorityValue: authorityObject,
    };
    const trustedBaseValue = pending.flushBaseUnknown ? null : pending.baseValue;
    const replayBaseValue = context.trustProvenanceBaseOnReplay ? pending.baseValue : trustedBaseValue;
    const allowNullBase =
        pending.baseValue === null &&
        !pending.flushBaseUnknown &&
        pending.baseDocumentPresence !== undefined &&
        pending.baseDocumentPresence.slot === undefined;
    const projectedFlushValue = projectPendingFlush({
        ...sides,
        key: context.key,
        baseValue: replayBaseValue,
        allowNullBase,
        replayable: context.hasReplayableFlush && rawValueCount === 1,
        identityByField: context.crdtEntityIdentity,
        documentPresence: pending.baseDocumentPresence,
    });
    if (
        guardMergeUnchanged({
            toDurable,
            merged: projectedFlushValue,
            guardInboundValue: context.guardInboundValue,
            sameDurableValue: context.sameDurableValue,
        }) !== null
    ) {
        return { rebasedValue: projectedFlushValue, fieldRebase: sides, reanchoredAuthority: true };
    }
    if (context.toCrdt) {
        return {
            rebasedValue: rebasePendingOverAuthority({
                ...sides,
                trustedBaseValue,
                sameValue: context.sameDurableValue,
            }),
            fieldRebase: sides,
            reanchoredAuthority: true,
        };
    }
    return { rebasedValue: pending.value, fieldRebase: null, reanchoredAuthority: false };
}

function computeRebasedValue<TData, TWriteMetadata>(input: {
    readonly pending: RebaseablePendingWrite<TData, TWriteMetadata>;
    readonly authorityValue: TData | null;
    readonly rawValueCount: number;
    readonly document: Readonly<Record<string, unknown>> | undefined;
    readonly context: RebaseAdapterPendingWritesInput<TData, TWriteMetadata>;
}): RebaseAttemptResult<TData> {
    const { pending, authorityValue, rawValueCount, document, context } = input;
    if (context.rebasePending && authorityValue !== null) {
        let metadata: TWriteMetadata | null = null;
        if (pending.metadata !== null) {
            metadata = context.freezeMetadata(pending.metadata);
        }
        return {
            rebasedValue: context.rebasePending({
                baseValue: pending.baseValue,
                pendingValue: pending.value,
                hydratedValue: authorityValue,
                document,
                metadata,
                flushBaseUnknown: pending.flushBaseUnknown,
                baseDocumentPresence: pending.baseDocumentPresence,
            }),
            fieldRebase: null,
            reanchoredAuthority: true,
        };
    }
    if (isNonNullObject(authorityValue) && isNonNullObject(pending.value)) {
        return computeFieldRebase({
            pending,
            pendingObject: pending.value,
            authorityObject: authorityValue,
            rawValueCount,
            context,
        });
    }
    return {
        rebasedValue: pending.value,
        fieldRebase: null,
        reanchoredAuthority: pending.value === null,
    };
}

function rebaseSinglePresentPending<TData, TWriteMetadata>(input: {
    readonly plan: PlannedPendingRebase<TData, TWriteMetadata>;
    readonly authorityValue: TData | null;
    readonly rawValueCount: number;
    readonly document: Readonly<Record<string, unknown>> | undefined;
    readonly context: RebaseAdapterPendingWritesInput<TData, TWriteMetadata>;
}): number | null {
    const { plan, authorityValue, rawValueCount, document, context } = input;
    const { pending, expectedRevision, nextRevision } = plan;
    const isCurrent = (): boolean => context.isCurrentPending(pending, expectedRevision);
    if (!isCurrent()) {
        return null;
    }
    const attempt = computeRebasedValue({ pending, authorityValue, rawValueCount, document, context });
    if (!isCurrent()) {
        return null;
    }
    let guardedValue: TData | null;
    if (attempt.fieldRebase) {
        guardedValue = guardFieldRebase({
            sides: attempt.fieldRebase,
            rebasedValue: attempt.rebasedValue,
            guardInboundValue: context.guardInboundValue,
            sameDurableValue: context.sameDurableValue,
        });
    } else {
        guardedValue = context.guardInboundValue(attempt.rebasedValue, 'visible');
    }
    if (!isCurrent()) {
        return null;
    }
    const acceptedValue = context.projectLocalState(guardedValue, pending.value);
    if (!isCurrent()) {
        return null;
    }
    if (attempt.reanchoredAuthority) {
        const baseDocumentPresence = context.captureDocumentPresence();
        if (!isCurrent()) {
            return null;
        }
        pending.baseValue = authorityValue;
        pending.baseDocumentPresence = baseDocumentPresence;
        pending.flushBaseUnknown = baseDocumentPresence === undefined;
    }
    pending.value = acceptedValue;
    if (nextRevision !== null) {
        pending.revision = nextRevision;
    }
    return pending.revision;
}

export function rebaseAdapterPendingWrites<TData, TWriteMetadata>(
    context: RebaseAdapterPendingWritesInput<TData, TWriteMetadata>
): Map<RebaseablePendingWrite<TData, TWriteMetadata>, number> {
    const completed = new Map<RebaseablePendingWrite<TData, TWriteMetadata>, number>();
    const plans = planPendingRebases(context);
    if (context.authority.kind === 'absent') {
        for (const plan of plans) {
            const { pending, expectedRevision, nextRevision } = plan;
            if (!context.isCurrentPending(pending, expectedRevision)) {
                continue;
            }
            const baseDocumentPresence = context.captureDocumentPresence();
            if (!context.isCurrentPending(pending, expectedRevision)) {
                continue;
            }
            pending.baseValue = context.authority.fallbackBaseValue;
            pending.baseDocumentPresence = baseDocumentPresence;
            pending.flushBaseUnknown = baseDocumentPresence === undefined;
            if (nextRevision !== null) {
                pending.revision = nextRevision;
            }
            completed.set(pending, pending.revision);
        }
        return completed;
    }
    for (const plan of plans) {
        const settledRevision = rebaseSinglePresentPending({
            plan,
            authorityValue: context.authority.authorityValue,
            rawValueCount: context.authority.rawValueCount,
            document: context.authority.document,
            context,
        });
        if (settledRevision !== null) {
            completed.set(plan.pending, settledRevision);
        }
    }
    return completed;
}
