import { resolveMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';

import type { Track } from '#/modules/Arrangement/stores';

/** Whether a track's MIDI output route replaces its own instrument, valid or broken. */
export function hasReplacedLocalInstrument(track: Track, stripTracks: readonly Track[]): boolean {
    if (track.kind !== 'midi' || !track.midiOutputTrackId) {
        return false;
    }
    const destination = resolveMidiOutputDestinationTrack(stripTracks, track);
    return destination === null || destination.id !== track.id;
}
