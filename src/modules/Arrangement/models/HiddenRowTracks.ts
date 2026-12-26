import { hasTimelineRow } from './TimelineRowKinds';
import { type Track } from './Track';

/** How many tracks Show hidden tracks would bring back; a kind with no row is never one of them. */
export function countHiddenRowTracks(tracks: readonly Pick<Track, 'hidden' | 'kind'>[]): number {
    return tracks.filter((track) => track.hidden && hasTimelineRow(track.kind)).length;
}
