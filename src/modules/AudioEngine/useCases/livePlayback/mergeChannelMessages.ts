import {
    type AudioGraphMidiChannelEvent,
    type AudioGraphMidiNoteEvent,
    type AudioGraphScheduledMidiEvent,
} from '../../models/AudioGraphBackend';

import { isMidiNoteEvent } from './isMidiNoteEvent';

/** Where an event sits among others on its frame: releases, then channel messages, then strikes. */
function rankOnFrame(event: AudioGraphScheduledMidiEvent): number {
    if (!isMidiNoteEvent(event)) {
        return 1;
    }
    return event.isNoteOn ? 2 : 0;
}

/**
 * One frame-ordered programme from a target's notes and its channel messages.
 *
 * On a shared frame a release settles first, as before, and a controller or a
 * bend lands ahead of a strike, so a note written on the beat a pedal goes
 * down or a bend moves sounds under it. The sort is stable, so messages of one
 * frame keep the order their projection posted them in.
 */
export function mergeChannelMessages(
    notes: readonly AudioGraphMidiNoteEvent[],
    messages: readonly AudioGraphMidiChannelEvent[]
): AudioGraphScheduledMidiEvent[] {
    return [...notes, ...messages].sort(
        (left, right) => left.time - right.time || rankOnFrame(left) - rankOnFrame(right)
    );
}
