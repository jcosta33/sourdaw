import { type AppAction } from '#/utils/handlerContract';

import { type Track } from '../stores/trackStore';

import { restoredRoutingFromPatch, type RestoredRoutingPatch } from './restoredRoutingFromPatch';

type RestoreTrackPayload = Extract<AppAction, { type: 'restoreTrack' }>['payload'];

/**
 * Finds and applies a surviving-track routing patch from a `restoreTrack` payload
 * onto `track`, returning the patched fields or `null` if no patch applies. A
 * legacy patch that omits the MIDI output field leaves that route untouched.
 */
export function applyRestoreTrackRoutingPatch(track: Track, payload: RestoreTrackPayload): RestoredRoutingPatch | null {
    const batchRestoreTrackIds = new Set((payload.batchRestoreTracks ?? []).map((entry) => entry.trackId));
    if (batchRestoreTrackIds.has(track.id)) {
        return null;
    }
    const patch = payload.routingPatches.find((candidate) => candidate.trackId === track.id);
    if (!patch) {
        return null;
    }
    return restoredRoutingFromPatch(patch);
}
