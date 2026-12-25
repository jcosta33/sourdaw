import { getConflicts, getObjectId, type Doc } from '@automerge/automerge';

import { scalarValueForAutomerge, writeAssignedFloat64Leaves } from './writeAssignedFloat64Leaves';

type MutableContainer = { [key: string]: unknown };
type UnknownRecord = Record<string, unknown>;

export type SameHeadsReconcileInput = {
    doc: MutableContainer;
    key: string;
    baseValue: unknown;
    value: unknown;
};

export type SameHeadsReconcileResult =
    { readonly applied: false } | { readonly applied: true; readonly valueMatchesDesired: true };

type PlannedOp =
    | { readonly kind: 'set-key'; readonly target: UnknownRecord; readonly key: string; readonly value: unknown }
    | { readonly kind: 'delete-key'; readonly target: UnknownRecord; readonly key: string }
    | { readonly kind: 'set-index'; readonly target: unknown[]; readonly index: number; readonly value: unknown };

export function sameDocumentHeads(
    left: readonly string[] | null | undefined,
    right: readonly string[] | null | undefined
): boolean {
    if (!left || !right || left.length === 0 || left.length !== right.length) {
        return false;
    }
    for (let index = 0; index < left.length; index += 1) {
        if (left[index] !== right[index]) {
            return false;
        }
    }
    return true;
}

export function isSameHeadsExecutionEligible(input: {
    readonly canUseFastPath: boolean;
    readonly inPreview: boolean;
    readonly scoped: boolean;
    readonly hasObservedDocumentAuthority: boolean;
    readonly committedCacheIsDeferred: boolean;
    readonly committedSlotPresent: boolean;
    readonly lastCommittedMatchesRawDocument: boolean;
    readonly flushBaseUnknown: boolean;
    readonly baseMatchesCommitted: boolean;
    readonly committedAuthorityHeads: readonly string[] | null;
    readonly baseDocumentHeads: readonly string[] | null;
}): boolean {
    return (
        input.canUseFastPath &&
        !input.inPreview &&
        !input.scoped &&
        input.hasObservedDocumentAuthority &&
        !input.committedCacheIsDeferred &&
        input.committedSlotPresent &&
        input.lastCommittedMatchesRawDocument &&
        !input.flushBaseUnknown &&
        input.baseMatchesCommitted &&
        sameDocumentHeads(input.committedAuthorityHeads, input.baseDocumentHeads)
    );
}

export function canUseSameHeadsStorageFastPath(options?: {
    readonly toCrdt?: unknown;
    readonly fromCrdt?: unknown;
    readonly resolveConflicts?: unknown;
    readonly resolveCrdtConflicts?: unknown;
    readonly readRawCrdtValues?: unknown;
    readonly mutateCrdt?: unknown;
    readonly mutateCrdtWithMetadata?: unknown;
    readonly projectCommittedLocalState?: unknown;
    readonly preserveLocalRuntimeStateOnRecompute?: unknown;
    readonly validateBeforeMutation?: unknown;
}): boolean {
    if (!options) {
        return true;
    }
    return (
        !options.toCrdt &&
        !options.fromCrdt &&
        !options.resolveConflicts &&
        !options.resolveCrdtConflicts &&
        !options.readRawCrdtValues &&
        !options.mutateCrdt &&
        !options.mutateCrdtWithMetadata &&
        !options.projectCommittedLocalState &&
        !options.preserveLocalRuntimeStateOnRecompute &&
        !options.validateBeforeMutation
    );
}

export type SameHeadsBaselineTracker = {
    readonly enabled: boolean;
    captureHeads(getHeads: (() => readonly string[] | undefined) | undefined): readonly string[] | null;
    recordBaseline(heads: readonly string[] | null, matchesRawDocument: boolean): void;
    acceptDecoded(input: {
        readonly document: Readonly<Record<string, unknown>>;
        readonly key: string;
        readonly headsBefore: readonly string[] | null;
        readonly currentHeads: readonly string[] | undefined;
        readonly decodedPresent: boolean;
        readonly matchesDecoded: boolean;
    }): void;
    clear(): void;
    matches(heads: readonly string[] | null): boolean;
    matchesHeads(before: readonly string[] | null, after: readonly string[] | null): boolean;
    canReconcile(input: {
        readonly inPreview: boolean;
        readonly scoped: boolean;
        readonly hasObservedDocumentAuthority: boolean;
        readonly committedCacheIsDeferred: boolean;
        readonly committedSlotPresent: boolean;
        readonly flushBaseUnknown: boolean;
        readonly key: string;
        readonly doc: MutableContainer;
        readonly value: unknown;
        readonly baseValue: unknown;
        readonly baseMatchesCommitted: boolean;
        readonly baseDocumentHeads: readonly string[] | null;
        readonly currentHeads: readonly string[] | undefined;
    }): boolean;
};

export function createSameHeadsBaselineTracker(enabled: boolean): SameHeadsBaselineTracker {
    let authorityHeads: readonly string[] | null = null;
    let matchesRawDocument = false;
    return {
        enabled,
        captureHeads(getHeads) {
            if (!enabled) {
                return null;
            }
            const heads = getHeads?.();
            return heads && heads.length > 0 ? heads.slice() : null;
        },
        recordBaseline(heads, matches) {
            authorityHeads = heads;
            matchesRawDocument = enabled && matches;
        },
        acceptDecoded(input) {
            const headsUnchanged = enabled && sameDocumentHeads(input.headsBefore, input.currentHeads);
            authorityHeads = headsUnchanged ? input.headsBefore : null;
            matchesRawDocument =
                headsUnchanged &&
                input.decodedPresent &&
                input.matchesDecoded &&
                hasNoAutomergeSlotConflicts(input.document, input.key);
        },
        clear() {
            authorityHeads = null;
            matchesRawDocument = false;
        },
        matches(heads) {
            return matchesRawDocument && sameDocumentHeads(authorityHeads, heads);
        },
        matchesHeads(before, after) {
            return enabled && sameDocumentHeads(before, after);
        },
        canReconcile(input) {
            return (
                enabled &&
                matchesRawDocument &&
                input.value !== null &&
                isSameHeadsExecutionEligible({
                    canUseFastPath: enabled,
                    inPreview: input.inPreview,
                    scoped: input.scoped,
                    hasObservedDocumentAuthority: input.hasObservedDocumentAuthority,
                    committedCacheIsDeferred: input.committedCacheIsDeferred,
                    committedSlotPresent: input.committedSlotPresent,
                    lastCommittedMatchesRawDocument: matchesRawDocument,
                    flushBaseUnknown: input.flushBaseUnknown,
                    baseMatchesCommitted: input.baseMatchesCommitted,
                    committedAuthorityHeads: authorityHeads,
                    baseDocumentHeads: input.baseDocumentHeads,
                }) &&
                sameDocumentHeads(input.baseDocumentHeads, input.currentHeads) &&
                reconcileSameHeadsSlot({
                    doc: input.doc,
                    key: input.key,
                    baseValue: input.baseValue,
                    value: input.value,
                }).applied
            );
        },
    };
}

/**
 * Checks Automerge conflicts at the slot root only, matching `createAutomergeStorage`
 * and `reconcileCrdtSlot` when `resolveConflicts`, `resolveCrdtConflicts`, and
 * `readRawCrdtValues` are absent. Non-Automerge plain objects have no conflicts.
 */
export function hasNoAutomergeSlotConflicts(doc: Readonly<Record<string, unknown>>, key: string): boolean {
    if (typeof getObjectId(doc) !== 'string') {
        return true;
    }
    const conflicts = getConflicts(doc as Doc<MutableContainer>, key);
    if (!conflicts) {
        return true;
    }
    for (const conflictKey in conflicts) {
        if (Object.hasOwn(conflicts, conflictKey)) {
            return false;
        }
    }
    return true;
}

function isPlainRecord(value: unknown): value is UnknownRecord {
    return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

function isPlainArray(value: unknown): value is unknown[] {
    return Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype;
}

function hasOnlyEnumerableStringDataKeys(record: object, expectedCount?: number): boolean {
    const keys = Reflect.ownKeys(record);
    if (expectedCount !== undefined && keys.length !== expectedCount) {
        return false;
    }
    for (let index = 0; index < keys.length; index += 1) {
        const key = keys[index];
        if (typeof key !== 'string') {
            return false;
        }
        const descriptor = Object.getOwnPropertyDescriptor(record, key);
        if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
            return false;
        }
    }
    return true;
}

function isStrictJsonArray(value: unknown[], seen: Set<object>): boolean {
    if (seen.has(value) || Reflect.ownKeys(value).length !== value.length + 1) {
        return false;
    }
    seen.add(value);
    try {
        for (let index = 0; index < value.length; index += 1) {
            const descriptor = Object.getOwnPropertyDescriptor(value, index);
            if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
                return false;
            }
            if (!isStrictJsonValue(descriptor.value, seen)) {
                return false;
            }
        }
        return true;
    } finally {
        seen.delete(value);
    }
}

function isStrictJsonRecord(value: UnknownRecord, seen: Set<object>): boolean {
    if (seen.has(value)) {
        return false;
    }
    seen.add(value);
    try {
        const keys = Reflect.ownKeys(value);
        for (let index = 0; index < keys.length; index += 1) {
            const key = keys[index];
            if (typeof key !== 'string' || key === '__proto__') {
                return false;
            }
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
                return false;
            }
            if (!isStrictJsonValue(descriptor.value, seen)) {
                return false;
            }
        }
        return true;
    } finally {
        seen.delete(value);
    }
}

function isStrictJsonValue(value: unknown, seen: Set<object> = new Set()): boolean {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
        return true;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) && !Object.is(value, -0);
    }
    if (isPlainArray(value)) {
        return isStrictJsonArray(value, seen);
    }
    if (isPlainRecord(value)) {
        return isStrictJsonRecord(value, seen);
    }
    return false;
}

function hasPlainDataDescriptor(container: object, key: string | number): boolean {
    const descriptor = Object.getOwnPropertyDescriptor(container, key);
    return Boolean(descriptor && descriptor.enumerable && 'value' in descriptor);
}

type PlanContext = {
    readonly ops: PlannedOp[];
    readonly seen: Set<object>;
};

type PlanNodeArgs = {
    readonly container: UnknownRecord | unknown[];
    readonly field: string | number;
    readonly base: unknown;
    readonly desired: unknown;
    readonly ctx: PlanContext;
};

type PlanRecordKeyArgs = {
    readonly current: UnknownRecord;
    readonly base: UnknownRecord;
    readonly desired: UnknownRecord;
    readonly key: string;
    readonly ctx: PlanContext;
};

function planRecordDesiredKey({ current, base, desired, key, ctx }: PlanRecordKeyArgs): boolean {
    if (key === '__proto__') {
        return false;
    }
    const desiredField = desired[key];
    const baseHasKey = Object.hasOwn(base, key);
    if (baseHasKey && Object.is(base[key], desiredField)) {
        return true;
    }
    if (!baseHasKey) {
        if (!isStrictJsonValue(desiredField)) {
            return false;
        }
        ctx.ops.push({ kind: 'set-key', target: current, key, value: desiredField });
        return true;
    }
    return planNodeDiff({ container: current, field: key, base: base[key], desired: desiredField, ctx });
}

function planRecordDeletions(
    current: UnknownRecord,
    base: UnknownRecord,
    desired: UnknownRecord,
    ops: PlannedOp[]
): boolean {
    for (const key in base) {
        if (!Object.hasOwn(base, key) || Object.hasOwn(desired, key)) {
            continue;
        }
        if (key === '__proto__') {
            return false;
        }
        ops.push({ kind: 'delete-key', target: current, key });
    }
    return true;
}

function planRecordDiff(args: {
    readonly current: UnknownRecord;
    readonly base: UnknownRecord;
    readonly desired: UnknownRecord;
    readonly ctx: PlanContext;
}): boolean {
    const { current, base, desired, ctx } = args;
    if (ctx.seen.has(base) || ctx.seen.has(desired)) {
        return false;
    }
    if (!hasOnlyEnumerableStringDataKeys(base) || !hasOnlyEnumerableStringDataKeys(desired)) {
        return false;
    }
    ctx.seen.add(base);
    ctx.seen.add(desired);
    try {
        for (const key in desired) {
            if (Object.hasOwn(desired, key) && !planRecordDesiredKey({ current, base, desired, key, ctx })) {
                return false;
            }
        }
        return planRecordDeletions(current, base, desired, ctx.ops);
    } finally {
        ctx.seen.delete(base);
        ctx.seen.delete(desired);
    }
}

function planArrayDiff(args: {
    readonly current: unknown[];
    readonly base: unknown[];
    readonly desired: unknown[];
    readonly ctx: PlanContext;
}): boolean {
    const { current, base, desired, ctx } = args;
    if (ctx.seen.has(base) || ctx.seen.has(desired)) {
        return false;
    }
    if (base.length !== desired.length || current.length !== desired.length) {
        return false;
    }
    if (Reflect.ownKeys(base).length !== base.length + 1 || Reflect.ownKeys(desired).length !== desired.length + 1) {
        return false;
    }
    ctx.seen.add(base);
    ctx.seen.add(desired);
    try {
        for (let index = 0; index < desired.length; index += 1) {
            if (!hasPlainDataDescriptor(base, index) || !hasPlainDataDescriptor(desired, index)) {
                return false;
            }
            const baseItem = base[index];
            const desiredItem = desired[index];
            if (Object.is(baseItem, desiredItem)) {
                continue;
            }
            if (!planNodeDiff({ container: current, field: index, base: baseItem, desired: desiredItem, ctx })) {
                return false;
            }
        }
        return true;
    } finally {
        ctx.seen.delete(base);
        ctx.seen.delete(desired);
    }
}

function isMutableRecordTarget(value: unknown): value is UnknownRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function planNodeDiff(args: PlanNodeArgs): boolean {
    const { container, field, base, desired, ctx } = args;
    const current = Array.isArray(container) ? container[field as number] : container[field as string];

    if (isPlainRecord(base) && isPlainRecord(desired)) {
        if (!isMutableRecordTarget(current)) {
            return false;
        }
        return planRecordDiff({ current, base, desired, ctx });
    }
    if (isPlainArray(base) && isPlainArray(desired)) {
        return Array.isArray(current) && planArrayDiff({ current, base, desired, ctx });
    }
    if (!isStrictJsonValue(desired)) {
        return false;
    }
    if (Array.isArray(container)) {
        ctx.ops.push({ kind: 'set-index', target: container, index: field as number, value: desired });
    } else {
        ctx.ops.push({ kind: 'set-key', target: container, key: field as string, value: desired });
    }
    return true;
}

function applyPlannedOps(ops: readonly PlannedOp[]): void {
    for (let index = 0; index < ops.length; index += 1) {
        const op = ops[index];
        if (!op) {
            continue;
        }
        if (op.kind === 'delete-key') {
            delete op.target[op.key];
            continue;
        }
        if (op.kind === 'set-key') {
            const assigned = scalarValueForAutomerge(op.target, op.value);
            op.target[op.key] = assigned;
            writeAssignedFloat64Leaves(op.target[op.key], op.value);
            continue;
        }
        const assigned = scalarValueForAutomerge(op.target, op.value);
        op.target[op.index] = assigned;
        writeAssignedFloat64Leaves(op.target[op.index], op.value);
    }
}

/**
 * Incrementally applies a local write when the caller proved the document's
 * heads have not moved since `baseValue` was captured. Subtrees satisfying
 * `Object.is(base, desired)` are skipped in O(1) without proxy reads or JSON
 * round-trips. Plans and validates every change before mutating so any bailout
 * leaves `doc[key]` untouched for the full `reconcileCrdtSlot` fallback.
 */
export function reconcileSameHeadsSlot(input: SameHeadsReconcileInput): SameHeadsReconcileResult {
    const { doc, key, baseValue, value } = input;
    if (!hasNoAutomergeSlotConflicts(doc, key)) {
        return { applied: false };
    }
    if (Object.is(baseValue, value)) {
        return { applied: true, valueMatchesDesired: true };
    }
    if (!Object.hasOwn(doc, key) || doc[key] === undefined) {
        return { applied: false };
    }

    const ctx: PlanContext = { ops: [], seen: new Set() };
    if (!planNodeDiff({ container: doc, field: key, base: baseValue, desired: value, ctx })) {
        return { applied: false };
    }
    applyPlannedOps(ctx.ops);
    return { applied: true, valueMatchesDesired: true };
}
