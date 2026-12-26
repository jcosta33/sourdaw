import { type AudioGraphScheduledMidiEvent } from '../../models/AudioGraphBackend';

import { isMidiNoteEvent } from './isMidiNoteEvent';
import { secondsToFrames } from './secondsToFrames';

/** Where an event sits among others on its frame: releases, then channel messages, then strikes. */
function rankOnFrame(event: AudioGraphScheduledMidiEvent): number {
    if (!isMidiNoteEvent(event)) {
        return 1;
    }
    return event.isNoteOn ? 2 : 0;
}

/**
 * The order the engine receives one target's events in: by the whole frame it
 * stamps each on, never by float seconds, then on a shared frame a release, a
 * channel message, a strike. Ties beyond that are left to a stable sort, so
 * events of one rank on one frame keep the order they were posted in.
 */
export function compareMidiEventsOnFrames(
    left: AudioGraphScheduledMidiEvent,
    right: AudioGraphScheduledMidiEvent,
    sampleRate: number
): number {
    return (
        secondsToFrames(left.time, sampleRate) - secondsToFrames(right.time, sampleRate) ||
        rankOnFrame(left) - rankOnFrame(right)
    );
}
