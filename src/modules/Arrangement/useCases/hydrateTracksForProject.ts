import { deduplicateClipIds } from '#/utils/deduplicateClipIds';
import { deduplicateTrackIds } from '#/utils/deduplicateTrackIds';
import { breakTrackParentCycles } from '#/utils/trackParentCycles';

import { normalizeTrack, type Track, type TrackKind } from '../models/Track';
import { trackStore } from '../stores/trackStore';

type HydrateTracksForProjectInput = {
    tracks: readonly (Partial<Track> & { id: string; name: string; kind: TrackKind })[];
};

export function hydrateTracksForProject({ tracks }: HydrateTracksForProjectInput): void {
    trackStore.set({
        tracks: deduplicateClipIds(breakTrackParentCycles(deduplicateTrackIds(tracks.map(normalizeTrack)))),
        selectedTrackId: null,
    });
}
