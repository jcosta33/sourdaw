import {
    type AudioGraphMidiChannelEvent,
    type AudioGraphMidiNoteEvent,
    type AudioGraphScheduledMidiEvent,
} from '../../models/AudioGraphBackend';

import { compareMidiEventsOnFrames } from './compareMidiEventsOnFrames';

/**
 * One frame-ordered programme from a target's notes and its channel messages.
 *
 * Ordered by the whole frame the writer indexes each event to, never by its
 * float seconds: two events the engine receives on one frame are ordered by
 * what they are, not by a sub-frame difference in how their seconds were
 * computed. On a shared frame a release settles first, and a controller or a
 * bend lands ahead of a strike, so a note written on the beat a pedal goes
 * down or a bend moves sounds under it. The sort is stable, so messages of one
 * frame keep the order they were posted in: a loop start's chase, posted after
 * the stored messages, stays the last word on its frame.
 */
export function mergeChannelMessages(
    notes: readonly AudioGraphMidiNoteEvent[],
    messages: readonly AudioGraphMidiChannelEvent[],
    sampleRate: number
): AudioGraphScheduledMidiEvent[] {
    return [...notes, ...messages].sort((left, right) => compareMidiEventsOnFrames(left, right, sampleRate));
}
