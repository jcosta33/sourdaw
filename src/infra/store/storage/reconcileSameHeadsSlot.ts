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

export function canUseSameHeadsStorageFastPath(options: {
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
    clear(): void;
    matches(heads: readonly string[] | null): boolean;
    canReconcile(input: {
        readonly inPreview: boolean;
        readonly scoped: boolean;
        readonly hasObservedDocumentAuthority: boolean;
        readonly committedCacheIsDeferred: boolean;
        readonly committedSlotPresent: boolean;
        readonly flushBaseUnknown: boolean;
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
        clear() {
            authorityHeads = null;
            matchesRawDocument = false;
        },
        matches(heads) {
            return matchesRawDocument && sameDocumentHeads(authorityHeads, heads);
        },
        canReconcile(input) {
            return (
                enabled &&
                matchesRawDocument &&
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
                sameDocumentHeads(input.baseDocumentHeads, input.currentHeads)
            );
        },
    };
}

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

function isStrictJsonValue(value: unknown): boolean {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
        return true;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) && !Object.is(value, -0);
    }
    if (isPlainArray(value)) {
        if (Reflect.ownKeys(value).length !== value.length + 1) {
            return false;
        }
        for (let index = 0; index < value.length; index += 1) {
            const descriptor = Object.getOwnPropertyDescriptor(value, index);
            if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
                return false;
            }
            if (!isStrictJsonValue(descriptor.value)) {
                return false;
            }
        }
        return true;
    }
    if (isPlainRecord(value)) {
        const keys = Reflect.ownKeys(value);
        for (let index = 0; index < keys.length; index += 1) {
            const key = keys[index];
            if (typeof key !== 'string') {
                return false;
            }
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
                return false;
            }
            if (!isStrictJsonValue(descriptor.value)) {
                return false;
            }
        }
        return true;
    }
    return false;
}

function hasPlainDataDescriptor(container: object, key: string | number): boolean {
    const descriptor = Object.getOwnPropertyDescriptor(container, key);
    return Boolean(descriptor && descriptor.enumerable && 'value' in descriptor);
}

function planRecordDiff(
    current: UnknownRecord,
    base: UnknownRecord,
    desired: UnknownRecord,
    ops: PlannedOp[]
): boolean {
    if (!hasOnlyEnumerableStringDataKeys(base) || !hasOnlyEnumerableStringDataKeys(desired)) {
        return false;
    }

    for (const key in desired) {
        if (!Object.hasOwn(desired, key)) {
            continue;
        }
        const desiredField = desired[key];
        const baseHasKey = Object.hasOwn(base, key);
        if (baseHasKey && Object.is(base[key], desiredField)) {
            continue;
        }
        if (!baseHasKey) {
            if (!isStrictJsonValue(desiredField)) {
                return false;
            }
            ops.push({ kind: 'set-key', target: current, key, value: desiredField });
            continue;
        }
        if (!planNodeDiff(current, key, base[key], desiredField, ops)) {
            return false;
        }
    }

    for (const key in base) {
        if (Object.hasOwn(base, key) && !Object.hasOwn(desired, key)) {
            ops.push({ kind: 'delete-key', target: current, key });
        }
    }

    return true;
}

function planArrayDiff(current: unknown[], base: unknown[], desired: unknown[], ops: PlannedOp[]): boolean {
    if (base.length !== desired.length || current.length !== desired.length) {
        return false;
    }
    if (Reflect.ownKeys(base).length !== base.length + 1 || Reflect.ownKeys(desired).length !== desired.length + 1) {
        return false;
    }

    for (let index = 0; index < desired.length; index += 1) {
        if (!hasPlainDataDescriptor(base, index) || !hasPlainDataDescriptor(desired, index)) {
            return false;
        }
        const baseItem = base[index];
        const desiredItem = desired[index];
        if (Object.is(baseItem, desiredItem)) {
            continue;
        }
        if (!planNodeDiff(current, index, baseItem, desiredItem, ops)) {
            return false;
        }
    }

    return true;
}

function planNodeDiff(
    container: UnknownRecord | unknown[],
    field: string | number,
    base: unknown,
    desired: unknown,
    ops: PlannedOp[]
): boolean {
    const current = Array.isArray(container) ? container[field as number] : container[field as string];

    if (isPlainRecord(base) && isPlainRecord(desired)) {
        if (!isPlainRecord(current) && !(typeof current === 'object' && current !== null && !Array.isArray(current))) {
            return false;
        }
        return planRecordDiff(current as UnknownRecord, base, desired, ops);
    }

    if (isPlainArray(base) && isPlainArray(desired)) {
        if (!Array.isArray(current)) {
            return false;
        }
        return planArrayDiff(current, base, desired, ops);
    }

    if (!isStrictJsonValue(desired)) {
        return false;
    }

    if (Array.isArray(container)) {
        ops.push({ kind: 'set-index', target: container, index: field as number, value: desired });
    } else {
        ops.push({ kind: 'set-key', target: container, key: field as string, value: desired });
    }
    return true;
}

function applyPlannedOps(ops: readonly PlannedOp[]): void {
    for (let index = 0; index < ops.length; index += 1) {
        const op = ops[index]!;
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

    const ops: PlannedOp[] = [];
    if (!planNodeDiff(doc, key, baseValue, value, ops)) {
        return { applied: false };
    }
    applyPlannedOps(ops);
    return { applied: true, valueMatchesDesired: true };
}
