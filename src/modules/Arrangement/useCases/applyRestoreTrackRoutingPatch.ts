import { type AppAction } from '#/utils/handlerContract';

import { type Track } from '../stores/trackStore';

type RestoreTrackPayload = Extract<AppAction, { type: 'restoreTrack' }>['payload'];
type RestoredRoutingPatch = Pick<Track, 'outputId' | 'sends'> & {
    readonly midiOutputTrackId?: Track['midiOutputTrackId'];
};

type RoutingPatch = RestoreTrackPayload['routingPatches'][number];

/** Fields one guarded routing patch restores; a legacy patch leaves the MIDI route untouched. */
export function restoredRoutingFromPatch(patch: RoutingPatch): RestoredRoutingPatch {
    const routing: RestoredRoutingPatch = {
        outputId: patch.replacement.outputId,
        sends: patch.replacement.sends.map((send) => ({
            busId: send.busId,
            level: send.level,
            preFader: send.preFader,
        })),
    };
    if (Object.hasOwn(patch.replacement, 'midiOutputTrackId')) {
        return { ...routing, midiOutputTrackId: patch.replacement.midiOutputTrackId ?? null };
    }
    return routing;
}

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
