import { type AppAction } from '#/utils/handlerContract';

import { type Track } from '../stores/trackStore';

type RestoreTrackPayload = Extract<AppAction, { type: 'restoreTrack' }>['payload'];
type RoutingPatch = RestoreTrackPayload['routingPatches'][number];

export type RestoredRoutingPatch = Pick<Track, 'outputId' | 'sends'> & {
    readonly midiOutputTrackId?: Track['midiOutputTrackId'];
};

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
