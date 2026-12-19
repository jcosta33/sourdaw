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
        encodeTracks: (tracks: Track[]) => Track[];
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
    const merged = projectPendingFlush({
        key: 'tracks',
        baseValue: input.baseValue,
        pendingValue: input.hydratedValue,
        authorityValue: input.pendingValue,
        replayable: true,
        toDurable: ({ tracks }) => ({ tracks: dependencies.encodeTracks(tracks) }),
        identityByField: dependencies.identityByField,
        documentPresence: input.baseDocumentPresence,
    });
    if (merged === null) {
        return input.hydratedValue;
    }
    // The merge runs on the document's stored encoding: `toCrdt` drops a
    // legacy-value fill key that absence already reads as. Decode the merged
    // tracks back to the store shape, as `fromCrdt` does for a plain hydrate.
    const rebased = { ...input.hydratedValue, tracks: dependencies.decodeTracks(merged) };
    // A merge that changed nothing is still this write: prepared-state writers
    // check their next state by reference after the set.
    return valuesEqual(rebased, input.pendingValue) ? input.pendingValue : rebased;
}
