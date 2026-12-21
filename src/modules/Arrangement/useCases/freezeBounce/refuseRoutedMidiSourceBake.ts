import { notifyUser } from '#/utils/Notification/notifyUser';

import { type Track } from '../../models/Track';

/**
 * Freeze and bounce must not persist the silence a routed source renders in its
 * own subgraph: its notes sound on the destination track. The route is the
 * reason this target cannot bake alone, so tell the musician how to proceed.
 */
function routedMidiSourceBakeRefusal(track: Pick<Track, 'name' | 'kind' | 'midiOutputTrackId'>): string | null {
    if (track.kind !== 'midi' || !track.midiOutputTrackId) {
        return null;
    }
    return (
        `Track "${track.name}" routes its MIDI notes to another track. ` +
        'Clear its MIDI routing before freezing or bouncing it.'
    );
}

/** Tell the musician why this bake cannot run, and return whether it was refused. */
export function refuseRoutedMidiSourceBake(track: Pick<Track, 'name' | 'kind' | 'midiOutputTrackId'>): boolean {
    const refusal = routedMidiSourceBakeRefusal(track);
    if (!refusal) {
        return false;
    }
    notifyUser(refusal, 'warning');
    return true;
}
