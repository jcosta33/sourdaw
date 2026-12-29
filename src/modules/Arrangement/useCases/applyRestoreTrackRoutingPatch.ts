import { type AppAction } from '#/utils/handlerContract';

import { type Track } from '../stores/trackStore';

type RestoreTrackPayload = Extract<AppAction, { type: 'restoreTrack' }>['payload'];

/**
 * Finds and applies a surviving-track routing patch from a `restoreTrack` payload
 * onto `track`, returning the patched fields or `null` if no patch applies.
 */
export function applyRestoreTrackRoutingPatch(
    track: Track,
    payload: RestoreTrackPayload
): Pick<Track, 'outputId' | 'sends' | 'midiOutputTrackId'> | null {
    const batchRestoreTrackIds = new Set((payload.batchRestoreTracks ?? []).map((entry) => entry.trackId));
    if (batchRestoreTrackIds.has(track.id)) {
        return null;
    }
    const patch = payload.routingPatches.find((candidate) => candidate.trackId === track.id);
    if (!patch) {
        return null;
    }
    return {
        outputId: patch.replacement.outputId,
        sends: patch.replacement.sends.map((send) => ({
            busId: send.busId,
            level: send.level,
            preFader: send.preFader,
        })),
        midiOutputTrackId: patch.replacement.midiOutputTrackId ?? null,
    };
}
