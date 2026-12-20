import { projectPendingFlush } from '#/infra/store/storage/projectPendingFlush';
import { type CrdtEntityIdentityByField, type CrdtSlotPresence } from '#/infra/store/storage/reconcileCrdtSlot';
import { valuesEqual } from '#/utils/structuralEquality';

import type { Track } from '../models/Track';

export type TrackPendingRebaseInput<TState extends { tracks: Track[] }> = {
    baseValue: TState | null;
    pendingValue: TState | null;
    hydratedValue: TState;
    flushBaseUnknown: boolean;
    baseDocumentPresence: CrdtSlotPresence | undefined;
};

/**
 * The pending tracks rebased over the document's authority by the flush's own
 * three-way reconcile (issue 5521): a track the peer changed and another the
 * write changed both survive, and two edits inside the same track merge by
 * row identity (`id`, or a send's busId) instead of the document's row
 * replacing the write's.
 *
 * The roles of the reconcile are swapped on purpose: the document (hydrated)
 * is the value written over the pending one. A leaf the authority changed
 * therefore keeps the authority's value — a concurrent change to the same
 * leaf stays detected by the commit validators — while a pending change the
 * authority did not touch survives.
 */
export function rebasePendingTracks<TState extends { tracks: Track[] }>(
    input: TrackPendingRebaseInput<TState>,
    dependencies: {
        toDurable: (value: TState) => Partial<TState>;
        decodeTracks: (value: TState) => Track[];
        identityByField: CrdtEntityIdentityByField;
    }
): TState | null {
    if (input.pendingValue === null) {
        return null;
    }
    if (input.baseValue === null || input.flushBaseUnknown) {
        return input.hydratedValue;
    }
    const hydratedValue = includeLegacyVcaRows(input.hydratedValue, input.pendingValue);
    const merged = projectPendingFlush({
        key: 'tracks',
        baseValue: input.baseValue,
        pendingValue: hydratedValue,
        authorityValue: input.pendingValue,
        replayable: true,
        toDurable: dependencies.toDurable,
        identityByField: dependencies.identityByField,
        documentPresence: input.baseDocumentPresence,
    });
    if (merged === null) {
        return input.hydratedValue;
    }
    // The merge runs on the document's stored encoding: `toCrdt` drops a
    // legacy-value fill key that absence already reads as. Decode the merged
    // tracks back to the store shape, as `fromCrdt` does for a plain hydrate.
    const rebased = { ...hydratedValue, tracks: dependencies.decodeTracks(merged) };
    // The decode writes an optional field as an own `undefined` key where the
    // write's own state omitted it: both read the same. A merge that changed
    // nothing is still this write — prepared-state writers check their next
    // state by reference after the set — so keep the intended state object.
    const reconciled = mergeRecordFields({
        base: input.baseValue,
        authority: hydratedValue,
        pending: input.pendingValue,
        merged: rebased,
        identityByField: dependencies.identityByField,
    }) as TState;
    if (valuesEqual(withoutUndefinedKeys(reconciled), withoutUndefinedKeys(input.pendingValue))) {
        return input.pendingValue;
    }
    return reconciled;
}

/**
 * A nested plain record is a field before it is a set of leaves. When that
 * record holds a conflicting leaf — both sides changed the same leaf — the
 * document's record stands whole: merging the other leaves would splice the
 * pending write's extras into a record whose shape the peer replaced (a
 * `freezeState` whose status no longer freezes must not keep a
 * `renderProgress` leaf). A record both sides changed on different leaves
 * keeps the per-leaf merge, and identity-bearing collections keep merging
 * row by row with their rows merged field by field.
 */
/**
 * Records whose `status` names a state machine: leaves belonging to different
 * states do not compose, so a conflict inside one takes the authority's record
 * whole. Every other nested record — parameter maps, device state, render
 * settings, overrides — merges leaf by leaf.
 */
const ATOMIC_STATE_RECORD_FIELDS: ReadonlySet<string> = new Set(['freezeState']);

/**
 * A legacy dormant `vca` track is not a TrackKind, so the snapshot sanitizer
 * drops it from the hydrated (authority) value while the document still holds
 * the row and the pending write carries it. Restore those rows on the
 * authority side before reconciling: otherwise the swapped reconcile reads
 * the projection loss as an authority deletion and drops the pending edit.
 */
function isLegacyVcaTrack(track: Track): boolean {
    const kind: unknown = Reflect.get(track, 'kind');
    return kind === 'vca';
}

function includeLegacyVcaRows<TState extends { tracks: Track[] }>(hydrated: TState, pending: TState): TState {
    const missing = pending.tracks.filter(
        (track) => isLegacyVcaTrack(track) && !hydrated.tracks.some((known) => known.id === track.id)
    );
    if (missing.length === 0) {
        return hydrated;
    }
    return { ...hydrated, tracks: [...hydrated.tracks, ...missing] };
}

type RecordMergeInput = {
    base: unknown;
    authority: unknown;
    pending: unknown;
    merged: unknown;
    identityByField: CrdtEntityIdentityByField;
};

function authorityRecordStandsWhole(
    field: string,
    baseField: unknown,
    authorityField: unknown,
    pendingField: unknown
): boolean {
    return (
        ATOMIC_STATE_RECORD_FIELDS.has(field) &&
        isRecordValue(authorityField) &&
        hasConflictingLeaf(baseField, authorityField, pendingField)
    );
}

function mergeRecordFields(input: RecordMergeInput): unknown {
    const { base, authority, pending, merged, identityByField } = input;
    if (!isRecordValue(base) || !isRecordValue(authority) || !isRecordValue(pending) || !isRecordValue(merged)) {
        return merged;
    }
    for (const [field, mergedField] of Object.entries(merged)) {
        const authorityField = authority[field];
        const baseField = base[field];
        const pendingField = pending[field];
        if (authorityRecordStandsWhole(field, baseField, authorityField, pendingField)) {
            merged[field] = authorityField;
            continue;
        }
        if (Array.isArray(mergedField) && Array.isArray(authorityField)) {
            merged[field] = mergeRowArrays({
                fieldName: field,
                base: baseField,
                authority: authorityField,
                pending: pendingField,
                merged: mergedField,
                identityByField,
            });
        } else if (isRecordValue(mergedField) && isRecordValue(authorityField)) {
            merged[field] = mergeRecordFields({
                base: baseField,
                authority: authorityField,
                pending: pendingField,
                merged: mergedField,
                identityByField,
            });
        }
    }
    return merged;
}

/** Whether a record holds a leaf both the authority and the write changed differently. */
function hasConflictingLeaf(base: unknown, authority: unknown, pending: unknown): boolean {
    if (valuesEqual(base, authority) || valuesEqual(base, pending) || valuesEqual(authority, pending)) {
        return false;
    }
    if (isRecordValue(base) && isRecordValue(authority) && isRecordValue(pending)) {
        for (const field of new Set([...Object.keys(authority), ...Object.keys(pending)])) {
            if (hasConflictingLeaf(base[field], authority[field], pending[field])) {
                return true;
            }
        }
        return false;
    }
    return !Array.isArray(base) && !Array.isArray(authority) && !Array.isArray(pending);
}

type RowArrayMergeInput = {
    fieldName: string;
    base: unknown;
    authority: unknown;
    pending: unknown;
    merged: unknown;
    identityByField: CrdtEntityIdentityByField;
};

function mergeRowArrays(input: RowArrayMergeInput): unknown {
    const { fieldName, base, authority, pending, merged, identityByField } = input;
    if (!Array.isArray(base) || !Array.isArray(authority) || !Array.isArray(merged)) {
        return merged;
    }
    const identify = identityByField[fieldName] ?? identifyRowId;
    const baseById = rowsByIdentity(base, identify);
    const authorityById = rowsByIdentity(authority, identify);
    const pendingById = Array.isArray(pending) ? rowsByIdentity(pending, identify) : null;
    if (baseById === null || authorityById === null || pendingById === null) {
        return merged;
    }
    const reconciledRows: unknown[] = merged.map((row: unknown): unknown => {
        if (!isRecordValue(row)) {
            return row;
        }
        const identity = identify(row);
        if (identity === null) {
            return row;
        }
        const baseRow = baseById.get(identity);
        const authorityRow = authorityById.get(identity);
        const pendingRow = pendingById.get(identity);
        if (baseRow === undefined || authorityRow === undefined || pendingRow === undefined) {
            return row;
        }
        return mergeRecordFields({
            base: baseRow,
            authority: authorityRow,
            pending: pendingRow,
            merged: row,
            identityByField,
        });
    });
    return reconciledRows;
}

function identifyRowId(row: Record<string, unknown>): string | null {
    return typeof row.id === 'string' && row.id.length > 0 ? row.id : null;
}

function rowsByIdentity(
    rows: readonly unknown[],
    identify: (row: Record<string, unknown>) => string | null
): Map<string, Record<string, unknown>> | null {
    const result = new Map<string, Record<string, unknown>>();
    for (const row of rows) {
        if (!isRecordValue(row)) {
            return null;
        }
        const identity = identify(row);
        if (identity === null || result.has(identity)) {
            return null;
        }
        result.set(identity, row);
    }
    return result;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withoutUndefinedKeys(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(withoutUndefinedKeys);
    }
    if (typeof value === 'object' && value !== null) {
        const result: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value)) {
            if (entry !== undefined) {
                result[key] = withoutUndefinedKeys(entry);
            }
        }
        return result;
    }
    return value;
}
