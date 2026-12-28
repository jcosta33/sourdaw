import { type Track } from '../../models/TrackViewTypes';

/**
 * Whether the arrangement has a user track to lay out. The master and a VCA have no row, and a
 * folder is only a container, so a project holding only those shows the empty arrangement.
 */
export function hasUserArrangeTracks(tracks: readonly Pick<Track, 'kind'>[]): boolean {
    return tracks.some((track) => track.kind !== 'master' && track.kind !== 'folder' && track.kind !== 'vca');
}
