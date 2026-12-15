import { type AppAction } from '#/utils/handlerContract';

import { type Track } from '../stores/trackStore';

import { applyRestoreTrackRoutingPatch } from './applyRestoreTrackRoutingPatch';

type RestoreTrackPayload = Extract<AppAction, { type: 'restoreTrack' }>['payload'];

/** Applies surviving-track routing patches and inserts the restored track at its witness index. */
export function buildRestoredTracks(
    existingTracks: readonly Track[],
    payload: RestoreTrackPayload,
    restoredTrack: Track
): Track[] {
    const batchRestoreTracks = payload.batchRestoreTracks ?? [];
    const tracks = existingTracks.map((track) => {
        const patchedRouting = applyRestoreTrackRoutingPatch(track, payload);
        return patchedRouting ? { ...track, ...patchedRouting } : track;
    });
    const missingEarlierSiblingCount = batchRestoreTracks.filter(
        (candidate) =>
            candidate.trackId !== payload.trackId &&
            candidate.trackIndex < payload.trackIndex &&
            !existingTracks.some((track) => track.id === candidate.trackId)
    ).length;
    const insertionIndex = Math.min(Math.max(payload.trackIndex - missingEarlierSiblingCount, 0), tracks.length);
    tracks.splice(insertionIndex, 0, restoredTrack);
    return tracks;
}
