import { type AppAction } from '#/utils/handlerContract';
import { resolveCapturedInsertionIndex } from '#/utils/resolveCapturedInsertionIndex';

import { type Track } from '../stores/trackStore';

import { applyRestoreTrackRoutingPatch } from './applyRestoreTrackRoutingPatch';

type RestoreTrackPayload = Extract<AppAction, { type: 'restoreTrack' }>['payload'];

/** Beside its captured neighbours; entries that carry no captured order use the numeric slot. */
function resolveTrackInsertionIndex(existingTracks: readonly Track[], payload: RestoreTrackPayload): number {
    if (payload.listOrder) {
        const currentIds = existingTracks.map((track) => track.id);
        return resolveCapturedInsertionIndex(currentIds, payload.trackId, payload.listOrder.trackIds);
    }
    const batchRestoreTracks = payload.batchRestoreTracks ?? [];
    const missingEarlierSiblingCount = batchRestoreTracks.filter(
        (candidate) =>
            candidate.trackId !== payload.trackId &&
            candidate.trackIndex < payload.trackIndex &&
            !existingTracks.some((track) => track.id === candidate.trackId)
    ).length;
    return Math.min(Math.max(payload.trackIndex - missingEarlierSiblingCount, 0), existingTracks.length);
}

/** Applies surviving-track routing patches and puts the restored track back in its place. */
export function buildRestoredTracks(
    existingTracks: readonly Track[],
    payload: RestoreTrackPayload,
    restoredTrack: Track
): Track[] {
    const tracks = existingTracks.map((track) => {
        const patchedRouting = applyRestoreTrackRoutingPatch(track, payload);
        return patchedRouting ? { ...track, ...patchedRouting } : track;
    });
    tracks.splice(resolveTrackInsertionIndex(existingTracks, payload), 0, restoredTrack);
    return tracks;
}
