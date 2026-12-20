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
    document?: unknown;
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
    const legacyRows = includeLegacyVcaRows({
        hydrated: input.hydratedValue,
        pending: input.pendingValue,
        document: input.document,
        presence: input.baseDocumentPresence,
        decodeTracks: dependencies.decodeTracks,
    });
    const hydratedValue = legacyRows.hydrated;
    const pendingValue = legacyRows.pending;
    const merged = projectPendingFlush({
        key: 'tracks',
        baseValue: input.baseValue,
        pendingValue: hydratedValue,
        authorityValue: pendingValue,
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
        pending: pendingValue,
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

function isLegacyVcaTrack(track: Track): boolean {
    const kind: unknown = Reflect.get(track, 'kind');
    return kind === 'vca';
}

function documentTrackRows(document: unknown): Track[] {
    if (typeof document !== 'object' || document === null) {
        return [];
    }
    const slot: unknown = Reflect.get(document, 'tracks');
    if (typeof slot !== 'object' || slot === null) {
        return [];
    }
    const rows: unknown = Reflect.get(slot, 'tracks');
    if (!Array.isArray(rows)) {
        return [];
    }
    return rows.filter((row): row is Track => typeof row === 'object' && row !== null && !Array.isArray(row));
}

/**
 * A legacy dormant `vca` track is not a TrackKind, so the snapshot sanitizer
 * drops it from the hydrated (authority) value while the document still holds
 * the row and the pending write carries it. Restore those rows on the authority
 * side before reconciling: otherwise the swapped reconcile reads the projection
 * loss as an authority deletion and drops the pending edit. The authority's own
 * document row is the content (a peer edit survives; a peer deletion stays
 * deleted), placed where the pending order had it so its restoration is not
 * read as a reorder.
 */
function presenceTrackIds(presence: CrdtSlotPresence | undefined): Set<string> {
    const slot = presence?.slot;
    if (typeof slot !== 'object' || slot === null) {
        return new Set();
    }
    const rows: unknown = Reflect.get(slot, 'tracks');
    if (!Array.isArray(rows)) {
        return new Set();
    }
    const ids = new Set<string>();
    for (const row of rows) {
        if (typeof row !== 'object' || row === null) {
            continue;
        }
        const id: unknown = Reflect.get(row, 'id');
        if (typeof id === 'string') {
            ids.add(id);
        }
    }
    return ids;
}

function restoredLegacyVcaRows(
    missing: Track[],
    authorityById: Map<string, Track>,
    presenceIds: Set<string>
): Map<string, Track> {
    const restored = new Map<string, Track>();
    for (const track of missing) {
        const authorityRow = authorityById.get(track.id);
        if (authorityRow) {
            restored.set(track.id, authorityRow);
            continue;
        }
        if (!presenceIds.has(track.id)) {
            // The document never held this row: it is the writer's own legacy
            // seed, so its pending content stands in for the authority.
            restored.set(track.id, track);
        }
    }
    return restored;
}

function omitLegacyVcaRowsDeletedByAuthority<TState extends { tracks: Track[] }>(
    pending: TState,
    missing: Track[],
    restoredById: Map<string, Track>
): TState {
    const deletedIds = new Set(missing.filter((track) => !restoredById.has(track.id)).map((track) => track.id));
    if (deletedIds.size === 0) {
        return pending;
    }
    return { ...pending, tracks: pending.tracks.filter((track) => !deletedIds.has(track.id)) };
}

function insertRestoredLegacyVcaRows(
    hydrated: Track[],
    hydratedIds: Set<string>,
    pending: Track[],
    restoredById: Map<string, Track>
): Track[] {
    const anchored = new Map<string, Track[]>();
    const trailing: Track[] = [];
    for (const [index, track] of pending.entries()) {
        const row = restoredById.get(track.id);
        if (!row) {
            continue;
        }
        const anchor = pending.slice(index + 1).find((later) => hydratedIds.has(later.id));
        if (!anchor) {
            trailing.push(row);
            continue;
        }
        const bucket = anchored.get(anchor.id);
        if (bucket) {
            bucket.push(row);
        } else {
            anchored.set(anchor.id, [row]);
        }
    }
    const tracks: Track[] = [];
    for (const track of hydrated) {
        const before = anchored.get(track.id);
        if (before) {
            tracks.push(...before);
        }
        tracks.push(track);
    }
    tracks.push(...trailing);
    return tracks;
}

function includeLegacyVcaRows<TState extends { tracks: Track[] }>(input: {
    hydrated: TState;
    pending: TState;
    document: unknown;
    presence: CrdtSlotPresence | undefined;
    decodeTracks: (value: TState) => Track[];
}): { hydrated: TState; pending: TState } {
    const { hydrated, pending, document, presence, decodeTracks } = input;
    const hydratedIds = new Set(hydrated.tracks.map((track) => track.id));
    const missing = pending.tracks.filter((track) => isLegacyVcaTrack(track) && !hydratedIds.has(track.id));
    if (missing.length === 0) {
        return { hydrated, pending };
    }
    const decodedDocument = decodeTracks({ ...hydrated, tracks: documentTrackRows(document) });
    const authorityById = new Map(decodedDocument.map((track) => [track.id, track]));
    const restoredById = restoredLegacyVcaRows(missing, authorityById, presenceTrackIds(presence));
    const nextPending = omitLegacyVcaRowsDeletedByAuthority(pending, missing, restoredById);
    if (restoredById.size === 0) {
        return { hydrated, pending: nextPending };
    }
    const tracks = insertRestoredLegacyVcaRows(hydrated.tracks, hydratedIds, pending.tracks, restoredById);
    return { hydrated: { ...hydrated, tracks }, pending: nextPending };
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
