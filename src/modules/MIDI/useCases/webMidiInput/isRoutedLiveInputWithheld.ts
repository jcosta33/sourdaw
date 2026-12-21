import {
    resolveDisabledMidiOutputDestinationTrack,
    resolveMidiOutputDestinationTrack,
    shouldWithholdTrackMidi,
} from '#/utils/midiOutputRouting';

import { resolveInstrumentTrack } from './resolveInstrumentTrack';

import type { Track, TrackStoreState } from '#/modules/Arrangement/stores';

/**
 * A routed source's own strip no longer gates the voices its live input reaches:
 * the notes go to the destination instrument (or the parent Toaster). Withhold
 * that input while the source itself is muted or disabled, or its routed
 * destination is withheld by the scheduler's mute/cue-send rule.
 *
 * This mirrors the scheduler's source gate: a routed MIDI source is withheld
 * outright, while a Toaster child keeps the scheduler's muted cue-send exception
 * because the scheduler still treats that child as its own destination.
 */
function enabledBusTrackIds(trackState: TrackStoreState): ReadonlySet<string> {
    return new Set(
        trackState.tracks
            .filter((candidate) => candidate.kind === 'bus' && !candidate.disabled)
            .map((candidate) => candidate.id)
    );
}

function routedDestinationIsWithheld(
    trackState: TrackStoreState,
    targetTrack: Track,
    enabledBusIds: ReadonlySet<string>
): boolean {
    const routedDestination = resolveMidiOutputDestinationTrack(trackState.tracks, targetTrack);
    return (
        routedDestination !== null &&
        routedDestination.id !== targetTrack.id &&
        shouldWithholdTrackMidi(routedDestination, enabledBusIds)
    );
}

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
    const enabledBusIds = enabledBusTrackIds(trackState);
    if (routedDestinationIsWithheld(trackState, targetTrack, enabledBusIds)) {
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
    return shouldWithholdTrackMidi(targetTrack, enabledBusIds);
}
