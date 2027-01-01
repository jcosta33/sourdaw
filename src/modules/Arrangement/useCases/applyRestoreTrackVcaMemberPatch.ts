import { type AppAction } from '#/utils/handlerContract';

import { type Track } from '../stores/trackStore';

type RestoreTrackPayload = Extract<AppAction, { type: 'restoreTrack' }>['payload'];

/**
 * Finds and applies a surviving-track VCA member patch from a `restoreTrack` payload
 * onto `track`, returning the patched fields or `null` if no patch applies.
 */
export function applyRestoreTrackVcaMemberPatch(
    track: Track,
    payload: RestoreTrackPayload
): Pick<Track, 'vcaGroupId'> | null {
    const patches = payload.vcaMemberPatches;
    if (!patches || patches.length === 0) {
        return null;
    }
    const batchRestoreTrackIds = new Set((payload.batchRestoreTracks ?? []).map((entry) => entry.trackId));
    if (batchRestoreTrackIds.has(track.id)) {
        return null;
    }
    const patch = patches.find((candidate) => candidate.trackId === track.id);
    if (!patch) {
        return null;
    }
    return { vcaGroupId: patch.replacementVcaGroupId };
}
