import { hasTimelineRow } from '../models/TimelineRowKinds';
import { type Track } from '../models/Track';

import { filterTracksShownInViews } from './filterTracksShownInViews';

type VisibleTimelineTrack = Pick<Track, 'id' | 'kind' | 'parentId' | 'hidden' | 'collapsed'>;

function hasCollapsedAncestor(
    track: VisibleTimelineTrack,
    tracksById: ReadonlyMap<string, VisibleTimelineTrack>
): boolean {
    const visited = new Set<string>([track.id]);
    let parentId = track.parentId;
    while (parentId !== null && !visited.has(parentId)) {
        const parent = tracksById.get(parentId);
        if (!parent) {
            return false;
        }
        if (parent.kind === 'folder' && parent.collapsed) {
            return true;
        }
        visited.add(parentId);
        parentId = parent.parentId;
    }
    return false;
}

export function getVisibleTimelineTracks<TTrack extends VisibleTimelineTrack>(
    tracks: readonly TTrack[],
    showHiddenTracks = false
): TTrack[] {
    const tracksById = new Map<string, VisibleTimelineTrack>(tracks.map((track) => [track.id, track]));

    return filterTracksShownInViews(tracks, showHiddenTracks).filter((track) => {
        if (!hasTimelineRow(track.kind)) {
            return false;
        }
        return !hasCollapsedAncestor(track, tracksById);
    });
}
