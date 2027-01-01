import {
    resolveDisabledMidiOutputDestinationTrack,
    resolveMidiOutputDestinationTrack,
} from '#/utils/midiOutputRouting';

import { frozenBufferIdOf } from './frozenBufferIdOf';

import type { trackStore } from '#/modules/Arrangement/stores';

type SchedulerTrack = NonNullable<(typeof trackStore)['value']>['tracks'][number];

export type ScheduledMidiInstrumentRoute = {
    instrumentTrack: SchedulerTrack;
    routed: boolean;
    /** The source's own frozen buffer only while its route does not replace the local instrument. */
    frozenBufferId: string | undefined;
};

/**
 * The instrument a MIDI track's window voices, or null when its route leaves no
 * usable destination. A frozen source still routes: its local buffer only plays
 * while no route replaces the source's own instrument. A disabled destination
 * is returned so the window can withhold the route and chase its stored
 * controllers when the destination is enabled. A frozen destination already
 * prints the routes it was frozen with, so the source stays silent.
 */
export function resolveScheduledMidiInstrument(
    tracks: readonly SchedulerTrack[],
    track: SchedulerTrack
): ScheduledMidiInstrumentRoute | null {
    const destination =
        resolveMidiOutputDestinationTrack(tracks, track) ?? resolveDisabledMidiOutputDestinationTrack(tracks, track);
    if (!destination) {
        return null;
    }
    if (destination.id !== track.id) {
        if (!destination.disabled && frozenBufferIdOf(destination)) {
            return null;
        }
        return { instrumentTrack: destination, routed: true, frozenBufferId: undefined };
    }
    return { instrumentTrack: track, routed: false, frozenBufferId: frozenBufferIdOf(track) };
}
