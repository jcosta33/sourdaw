import {
    type AudioGraphMidiChannelEvent,
    type AudioGraphMidiNoteEvent,
    type AudioGraphScheduledMidiEvent,
} from '../../models/AudioGraphBackend';

import { isMidiNoteEvent } from './isMidiNoteEvent';

/** Where an event sits among others at one time: releases, then channel messages, then strikes. */
function rankOnFrame(event: AudioGraphScheduledMidiEvent): number {
    if (!isMidiNoteEvent(event)) {
        return 1;
    }
    return event.isNoteOn ? 2 : 0;
}

/**
 * One programme from a target's notes and its channel messages.
 *
 * The merged programme is chronological; on an exact time tie a release
 * settles first, then channel messages, then strikes, else posted order.
 *
 * Chronological order stays non-decreasing in frames when a strip's latency
 * compensation later shifts every time by the same amount, which a frame-keyed
 * reorder within a frame would not. A note's own release is never ahead of its
 * strike, because a note ends after it starts. The sort is stable, so messages
 * at one time keep the order their projection posted them in.
 */
export function mergeChannelMessages(
    notes: readonly AudioGraphMidiNoteEvent[],
    messages: readonly AudioGraphMidiChannelEvent[]
): AudioGraphScheduledMidiEvent[] {
    return [...notes, ...messages].sort(
        (left, right) => left.time - right.time || rankOnFrame(left) - rankOnFrame(right)
    );
}
