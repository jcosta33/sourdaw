import { type AppAction } from '#/utils/handlerContract';

import { type Track } from '../stores/trackStore';

type RestoreTrackPayload = Extract<AppAction, { type: 'restoreTrack' }>['payload'];

/** Applies surviving-track routing patches and inserts the restored track at its witness index. */
export function buildRestoredTracks(
    existingTracks: readonly Track[],
    payload: RestoreTrackPayload,
    restoredTrack: Track
): Track[] {
    const batchRestoreTracks = payload.batchRestoreTracks ?? [];
    const batchRestoreTrackIds = new Set(batchRestoreTracks.map((track) => track.trackId));
    const routingPatchById = new Map(payload.routingPatches.map((patch) => [patch.trackId, patch]));
    const tracks = existingTracks.map((track) => {
        const patch = routingPatchById.get(track.id);
        if (!patch || batchRestoreTrackIds.has(track.id)) {
            return track;
        }
        return {
            ...track,
            outputId: patch.replacement.outputId,
            sends: patch.replacement.sends.map((send) => ({
                busId: send.busId,
                level: send.level,
                preFader: send.preFader,
            })),
        };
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
