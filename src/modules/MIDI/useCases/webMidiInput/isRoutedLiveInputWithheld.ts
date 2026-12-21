import { resolveDisabledMidiOutputDestinationTrack, shouldWithholdTrackMidi } from '#/utils/midiOutputRouting';

import { resolveInstrumentTrack } from './resolveInstrumentTrack';

import type { TrackStoreState } from '#/modules/Arrangement/stores';

/**
 * A routed source's own strip no longer gates the voices its live input reaches:
 * the notes go to the destination instrument (or the parent Toaster), whose strip
 * is not muted. Withhold that input while the source itself or its routed
 * destination is muted or disabled.
 *
 * This mirrors the scheduler's source gate: a routed MIDI source is withheld
 * outright, while a Toaster child keeps the scheduler's muted cue-send exception
 * because the scheduler still treats that child as its own destination.
 */
export function isRoutedLiveInputWithheld(trackState: TrackStoreState | null, targetTrackId: string | null): boolean {
    if (!trackState || !targetTrackId) {
        return false;
    }
    const targetTrack = trackState.tracks.find((track) => track.id === targetTrackId);
    if (!targetTrack) {
        return false;
    }
    if (resolveDisabledMidiOutputDestinationTrack(trackState.tracks, targetTrack)) {
        return true;
    }
    if (!targetTrack.muted && !targetTrack.disabled) {
        return false;
    }
    const resolvedInstrument = resolveInstrumentTrack(trackState, targetTrackId);
    if (!resolvedInstrument || resolvedInstrument.instrumentTrack.id === targetTrack.id) {
        return false;
    }
    if (targetTrack.midiOutputTrackId) {
        return true;
    }
    const enabledBusIds = new Set(
        trackState.tracks
            .filter((candidate) => candidate.kind === 'bus' && !candidate.disabled)
            .map((candidate) => candidate.id)
    );
    return shouldWithholdTrackMidi(targetTrack, enabledBusIds);
}
