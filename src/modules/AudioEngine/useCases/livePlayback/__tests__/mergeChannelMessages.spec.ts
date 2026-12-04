/**
 * The merged programme of a hosted target is ordered by sample frame, the
 * engine's own order, and not by the float time two producers happened to
 * compute (#7685).
 *
 * Two events on one frame whose times differ by a hair must keep the order the
 * projection posted them in, or a clip's closing pedal lift lands after the
 * next clip's press and the pedal ends up. So each row gives a programme as
 * its producers emit it and names the order the engine receives it in.
 */

import { describe, expect, it } from 'vitest';

import { type AudioGraphMidiChannelEvent, type AudioGraphMidiNoteEvent } from '../../../models/AudioGraphBackend';
import { mergeChannelMessages } from '../mergeChannelMessages';

const SAMPLE_RATE = 48_000;

function note(label: string, time: number, isNoteOn: boolean, key = 60): AudioGraphMidiNoteEvent & { label: string } {
    return { label, time, note: key, velocity: 100, channel: 0, isNoteOn };
}

function pedal(label: string, time: number, value: number): AudioGraphMidiChannelEvent & { label: string } {
    return { label, time, channel: 0, message: { kind: 'control-change', controller: 64, value } };
}

function labels(events: readonly object[]): string[] {
    return events.map((event) => ('label' in event ? String(event.label) : ''));
}

describe('mergeChannelMessages', () => {
    it.each([
        {
            name: 'a lift one ulp after the next clip press, posted first, stays first',
            notes: [],
            messages: [pedal('lift', 4.000000000000001, 0), pedal('press', 4, 127)],
            expected: ['lift', 'press'],
        },
        {
            name: 'on one frame a release of another note, then a message, then a strike, whatever their sub-frame times',
            notes: [note('strike', 1, true, 60), note('release', 1.0000001, false, 62)],
            messages: [pedal('message', 1.00000005, 64)],
            expected: ['release', 'message', 'strike'],
        },
        {
            name: 'a note shorter than a frame keeps its strike ahead of its own release',
            notes: [note('strike', 2, true), note('own release', 2 + 5e-7, false)],
            messages: [],
            expected: ['strike', 'own release'],
        },
        {
            name: 'a same-key re-strike on the frame the old note ends follows that old release',
            notes: [note('old strike', 1, true), note('old release', 2, false), note('new strike', 2.0000001, true)],
            messages: [],
            expected: ['old strike', 'old release', 'new strike'],
        },
        {
            name: 'events on different frames ascend by frame, whatever their rank',
            notes: [note('early strike', 1, true), note('late release', 3, false, 62)],
            messages: [pedal('middle message', 2, 64)],
            expected: ['early strike', 'middle message', 'late release'],
        },
    ])('$name', ({ notes, messages, expected }) => {
        expect(labels(mergeChannelMessages(notes, messages, SAMPLE_RATE))).toEqual(expected);
    });
});
