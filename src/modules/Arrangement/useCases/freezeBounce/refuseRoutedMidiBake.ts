import { notifyUser } from '#/utils/Notification/notifyUser';

import { type Track } from '../../models/Track';

import { refuseRoutedMidiSourceBake } from './refuseRoutedMidiSourceBake';

type RoutedMidiTrack = Pick<Track, 'id' | 'name' | 'midiOutputTrackId'>;

/**
 * A destination's bounce includes the MIDI sources routed into it. Leaving
 * that route live would play those notes again through their destination's
 * instrument after the bounced audio plays the same performance.
 */
function routedMidiDestinationBakeRefusal(
    track: Pick<Track, 'id' | 'name'>,
    tracks: readonly RoutedMidiTrack[]
): string | null {
    const inboundSource = tracks.find(
        (candidate) => candidate.id !== track.id && candidate.midiOutputTrackId === track.id
    );
    if (!inboundSource) {
        return null;
    }
    return (
        `Track "${track.name}" receives routed MIDI notes from track "${inboundSource.name}". ` +
        'Clear its MIDI routing before bouncing it.'
    );
}

/** Tell the musician why this bake cannot run, and return whether it was refused. */
export function refuseRoutedMidiBake(
    track: Pick<Track, 'id' | 'name' | 'kind' | 'midiOutputTrackId'>,
    tracks: readonly RoutedMidiTrack[]
): boolean {
    if (refuseRoutedMidiSourceBake(track)) {
        return true;
    }
    const refusal = routedMidiDestinationBakeRefusal(track, tracks);
    if (!refusal) {
        return false;
    }
    notifyUser(refusal, 'warning');
    return true;
}
