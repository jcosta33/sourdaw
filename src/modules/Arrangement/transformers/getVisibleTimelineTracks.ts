import { hasTimelineRow } from '../models/TimelineRowKinds';
import { type Track } from '../models/Track';

import { filterTracksShownInViews } from './filterTracksShownInViews';
import { getOutermostCollapsedFolderId } from './getOutermostCollapsedFolderId';

type VisibleTimelineTrack = Pick<Track, 'id' | 'kind' | 'parentId' | 'hidden' | 'collapsed'>;

export function getVisibleTimelineTracks<TTrack extends VisibleTimelineTrack>(
    tracks: readonly TTrack[],
    showHiddenTracks = false
): TTrack[] {
    const tracksById = new Map<string, VisibleTimelineTrack>(tracks.map((track) => [track.id, track]));

    return filterTracksShownInViews(tracks, showHiddenTracks).filter((track) => {
        if (!hasTimelineRow(track.kind)) {
            return false;
        }
        return getOutermostCollapsedFolderId(track, tracksById) === null;
    });
}
