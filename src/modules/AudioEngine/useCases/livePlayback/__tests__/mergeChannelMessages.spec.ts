/**
 * The merged programme of a hosted target is frame-ordered (#7685).
 *
 * One table states the contract: the merged programme is ordered by the whole
 * frame the writer indexes each event to; on one frame a release settles first,
 * then channel messages, then strikes, else posted order. Sub-frame seconds
 * never decide an order, because the engine receives frames and a loop start's
 * chase, posted after the stored messages of its frame, must stay after them
 * however the two seconds were computed. Each row gives the notes as
 * `eventsForSpan` posts them (ascending time) and the messages as
 * `projectHostedChannelStream` posts them, then names the order the engine
 * receives them in.
 *
 * Sub-frame offsets stay below half a sample at 48 kHz, so they round to one
 * frame while their times still differ.
 */

import { describe, expect, it } from 'vitest';

import { type AudioGraphMidiChannelEvent, type AudioGraphMidiNoteEvent } from '../../../models/AudioGraphBackend';
import { mergeChannelMessages } from '../mergeChannelMessages';

const SAMPLE_RATE = 48_000;
const T = 2;
const FRAME = 1 / SAMPLE_RATE;

type Labelled<Event> = Event & { label: string };

function on(label: string, time: number, key = 60): Labelled<AudioGraphMidiNoteEvent> {
    return { label, time, note: key, velocity: 100, channel: 0, isNoteOn: true };
}

function off(label: string, time: number, key = 60): Labelled<AudioGraphMidiNoteEvent> {
    return { label, time, note: key, velocity: 0, channel: 0, isNoteOn: false };
}

function pedal(label: string, time: number, value: number): Labelled<AudioGraphMidiChannelEvent> {
    return { label, time, channel: 0, message: { kind: 'control-change', controller: 64, value } };
}

function labels(events: readonly object[]): string[] {
    return events.map((event) => ('label' in event ? String(event.label) : ''));
}

type Row = Readonly<{
    name: string;
    notes: readonly Labelled<AudioGraphMidiNoteEvent>[];
    messages: readonly Labelled<AudioGraphMidiChannelEvent>[];
    expected: readonly string[];
}>;

const rows: readonly Row[] = [
    {
        name: '1. a release of an earlier note, then a strike of another key, on one frame: release, strike',
        notes: [on('a on', 1, 62), off('a off', T, 62), on('b on', T + 1e-7, 64)],
        messages: [],
        expected: ['a on', 'a off', 'b on'],
    },
    {
        name: '2. a release then a same-key re-strike on one frame (legato): release, re-strike',
        notes: [on('old on', 1), off('old off', T), on('new on', T + 1e-7)],
        messages: [],
        expected: ['old on', 'old off', 'new on'],
    },
    // The projection gives every note a frame of its own (R8-B), so the notes
    // below arrive as `eventsForSpan` posts them: a sub-frame note released one
    // frame after its strike, a same-key re-strike on that release's frame.
    {
        name: '3a. a sub-frame note alone: its on before its own off',
        notes: [on('on', T), off('off', T + FRAME)],
        messages: [],
        expected: ['on', 'off'],
    },
    {
        name: '3b. a sub-frame note then a same-key re-strike on its release frame: strike, own release, re-strike',
        notes: [on('s1', T), off('o1', T + FRAME), on('s2', T + FRAME)],
        messages: [],
        expected: ['s1', 'o1', 's2'],
    },
    {
        name: '3c. two sub-frame notes on one key: s1, o1, s2, o2',
        notes: [on('s1', T), off('o1', T + FRAME), on('s2', T + FRAME), off('o2', T + 2 * FRAME)],
        messages: [],
        expected: ['s1', 'o1', 's2', 'o2'],
    },
    {
        name: '3. a strike float-earlier than a release of another key on its frame: the release still settles first',
        notes: [on('old on', 1, 62), on('strike', T, 64), off('release', T + 1e-7, 62)],
        messages: [],
        expected: ['old on', 'release', 'strike'],
    },
    {
        name: '4. a controller between a release and a strike on one frame: release, controller, strike',
        notes: [on('old on', 1, 62), off('release', T, 62), on('strike', T + 2e-7, 64)],
        messages: [pedal('controller', T + 1e-7, 64)],
        expected: ['old on', 'release', 'controller', 'strike'],
    },
    {
        name: '5. a lift and a press at one time, lift posted first: lift, then press',
        notes: [],
        messages: [pedal('lift', 4, 0), pedal('press', 4, 127)],
        expected: ['lift', 'press'],
    },
    {
        name: '6. a sustain press and a strike at one time: press before strike',
        notes: [on('strike', T)],
        messages: [pedal('press', T, 127)],
        expected: ['press', 'strike'],
    },
    {
        name: '7. a release, a message and a strike at one time: release, message, strike',
        notes: [on('old on', 1, 62), off('release', T, 62), on('strike', T, 64)],
        messages: [pedal('message', T, 64)],
        expected: ['old on', 'release', 'message', 'strike'],
    },
    {
        name: '8. a strike float-earlier than a message on its frame: the message still lands first',
        notes: [on('strike', T)],
        messages: [pedal('message', T + 1e-7, 64)],
        expected: ['message', 'strike'],
    },
    {
        name: '9. a message posted after another on its frame stays after it, though its seconds are earlier',
        notes: [],
        messages: [pedal('stored', T + 3e-7, 127), pedal('chase', T, 0)],
        expected: ['stored', 'chase'],
    },
    {
        name: '10. messages a whole frame apart keep frame order, whatever order they were posted in',
        notes: [],
        messages: [pedal('later', T + 1 / SAMPLE_RATE, 0), pedal('earlier', T, 127)],
        expected: ['earlier', 'later'],
    },
];

describe('mergeChannelMessages', () => {
    it.each(rows)('$name', ({ notes, messages, expected }) => {
        const first = mergeChannelMessages(notes, messages, SAMPLE_RATE);
        const second = mergeChannelMessages(notes, messages, SAMPLE_RATE);

        expect(labels(first)).toEqual(expected);
        expect(second).toEqual(first);
    });
});
