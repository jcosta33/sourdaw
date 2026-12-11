import { type Track } from '../models/Track';

import { filterTracksShownInViews } from './filterTracksShownInViews';

type VisibleTimelineTrack = Pick<Track, 'id' | 'kind' | 'parentId' | 'hidden' | 'collapsed'>;

export function getVisibleTimelineTracks<TTrack extends VisibleTimelineTrack>(
    tracks: readonly TTrack[],
    showHiddenTracks = false
): TTrack[] {
    const collapsedFolders = new Set(
        tracks.filter((track) => track.kind === 'folder' && track.collapsed).map((track) => track.id)
    );

    return filterTracksShownInViews(tracks, showHiddenTracks).filter((track) => {
        if (track.kind === 'master') {
            return false;
        }
        if (!track.parentId) {
            return true;
        }
        return !collapsedFolders.has(track.parentId);
    });
}
