import {
    type AudioGraphMidiChannelEvent,
    type AudioGraphMidiNoteEvent,
    type AudioGraphScheduledMidiEvent,
} from '../../models/AudioGraphBackend';

import { frameAt } from './frameAt';

const RELEASE_RANK = 0;
const MESSAGE_RANK = 1;
const STRIKE_RANK = 2;
/** A release of a note that began on its own frame, so it must follow its strike. */
const OWN_RELEASE_RANK = 3;

type RankedEvent = Readonly<{ event: AudioGraphScheduledMidiEvent; frame: number; rank: number }>;

function noteKey(event: AudioGraphMidiNoteEvent): string {
    return `${event.channel}:${event.note}`;
}

/**
 * Where each note sits among others on its frame: releases, then channel
 * messages, then strikes. A release whose own strike shares its frame is the
 * exception: it follows that strike, or the key would hang. The notes arrive
 * ascending by time, so the strike a release pairs with is the latest one of its
 * key before it.
 */
function rankNotes(notes: readonly AudioGraphMidiNoteEvent[], sampleRate: number): RankedEvent[] {
    const openStrikeFrames = new Map<string, number>();
    return notes.map((event) => {
        const frame = frameAt(event.time, sampleRate);
        const key = noteKey(event);
        if (event.isNoteOn) {
            openStrikeFrames.set(key, frame);
            return { event, frame, rank: STRIKE_RANK };
        }
        const strikeFrame = openStrikeFrames.get(key);
        openStrikeFrames.delete(key);
        return { event, frame, rank: strikeFrame === frame ? OWN_RELEASE_RANK : RELEASE_RANK };
    });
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
    const ranked: RankedEvent[] = [
        ...rankNotes(notes, sampleRate),
        ...messages.map((event) => ({ event, frame: frameAt(event.time, sampleRate), rank: MESSAGE_RANK })),
    ];
    return ranked.sort((left, right) => left.frame - right.frame || left.rank - right.rank).map(({ event }) => event);
}
