import {
    type AudioGraphMidiChannelEvent,
    type AudioGraphMidiNoteEvent,
    type AudioGraphScheduledMidiEvent,
} from '../../models/AudioGraphBackend';

import { frameAt } from './frameAt';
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
 * down or a bend moves sounds under it. Frames are the engine's own ordering,
 * so two times that round to one frame tie however they differ below it. The
 * sort is stable, so messages of one frame keep the order their projection
 * posted them in.
 */
export function mergeChannelMessages(
    notes: readonly AudioGraphMidiNoteEvent[],
    messages: readonly AudioGraphMidiChannelEvent[],
    sampleRate: number
): AudioGraphScheduledMidiEvent[] {
    return [...notes, ...messages].sort(
        (left, right) =>
            frameAt(left.time, sampleRate) - frameAt(right.time, sampleRate) || rankOnFrame(left) - rankOnFrame(right)
    );
}
