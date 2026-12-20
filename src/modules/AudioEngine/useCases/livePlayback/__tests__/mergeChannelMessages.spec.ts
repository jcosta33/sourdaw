/**
 * The merged programme of a hosted target is chronological (#7685).
 *
 * One table states the contract: the merged programme is chronological; on an
 * exact time tie a release settles first, then channel messages, then strikes,
 * else posted order. Chronological is what keeps the programme monotone in
 * frames under a strip's latency compensation, which shifts every time by one
 * fraction of a frame after this merge. Each row gives the notes as
 * `eventsForSpan` posts them (ascending time) and the messages as
 * `projectHostedChannelMessages` posts them, then names the order the engine
 * receives them in.
 *
 * Sub-frame offsets stay below half a sample at 48 kHz, so they round to one
 * frame while their times still differ.
 */

import { describe, expect, it } from 'vitest';

import {
    type AudioGraphMidiChannelEvent,
    type AudioGraphMidiNoteEvent,
    type AudioGraphScheduledMidiEvent,
} from '../../../models/AudioGraphBackend';
import { mergeChannelMessages } from '../mergeChannelMessages';

const SAMPLE_RATE = 48_000;
const T = 2;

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

function framesOf(events: readonly AudioGraphScheduledMidiEvent[]): number[] {
    return events.map((event) => Math.round(event.time * SAMPLE_RATE));
}

type Row = Readonly<{
    name: string;
    notes: readonly Labelled<AudioGraphMidiNoteEvent>[];
    messages: readonly Labelled<AudioGraphMidiChannelEvent>[];
    expected: readonly string[];
}>;

const rows: readonly Row[] = [
    {
        name: '1. a release of an earlier note, then a strike of another key, on one frame: chronological order',
        notes: [on('a on', 1, 62), off('a off', T, 62), on('b on', T + 1e-7, 64)],
        messages: [],
        expected: ['a on', 'a off', 'b on'],
    },
    {
        name: '2. a release then a same-key re-strike on one frame (legato): chronological order',
        notes: [on('old on', 1), off('old off', T), on('new on', T + 1e-7)],
        messages: [],
        expected: ['old on', 'old off', 'new on'],
    },
    {
        name: '3. a sub-frame note alone: its on before its own off',
        notes: [on('on', T), off('off', T + 5e-7)],
        messages: [],
        expected: ['on', 'off'],
    },
    {
        name: '4. a sub-frame note then a same-key re-strike on that frame: strike, own release, re-strike',
        notes: [on('s1', T), off('o1', T + 1e-7), on('s2', T + 1.5e-7)],
        messages: [],
        expected: ['s1', 'o1', 's2'],
    },
    {
        name: '5. two sub-frame notes on one key in one frame: s1, o1, s2, o2',
        notes: [on('s1', T), off('o1', T + 1e-7), on('s2', T + 2e-7), off('o2', T + 3e-7)],
        messages: [],
        expected: ['s1', 'o1', 's2', 'o2'],
    },
    {
        name: '6. a controller between a release and a strike on one frame: chronological order, release, controller, strike',
        notes: [on('old on', 1, 62), off('release', T, 62), on('strike', T + 2e-7, 64)],
        messages: [pedal('controller', T + 1e-7, 64)],
        expected: ['old on', 'release', 'controller', 'strike'],
    },
    {
        name: '7. a lift and a press at one time, lift posted first: lift, then press',
        notes: [],
        messages: [pedal('lift', 4, 0), pedal('press', 4, 127)],
        expected: ['lift', 'press'],
    },
    {
        name: '8. a sustain press and a strike at one time: press before strike',
        notes: [on('strike', T)],
        messages: [pedal('press', T, 127)],
        expected: ['press', 'strike'],
    },
    {
        name: '9. a release, a message and a strike at one time: release, message, strike',
        notes: [on('old on', 1, 62), off('release', T, 62), on('strike', T, 64)],
        messages: [pedal('message', T, 64)],
        expected: ['old on', 'release', 'message', 'strike'],
    },
    {
        name: '10. a message float-earlier than a note on its frame comes first: chronological, not frame rank',
        notes: [on('strike', T + 1e-7)],
        messages: [pedal('message', T, 64)],
        expected: ['message', 'strike'],
    },
];

describe('mergeChannelMessages', () => {
    it.each(rows)('$name', ({ notes, messages, expected }) => {
        const first = mergeChannelMessages(notes, messages);
        const second = mergeChannelMessages(notes, messages);

        expect(labels(first)).toEqual(expected);
        expect(second).toEqual(first);
    });

    it('stays non-decreasing in frames, with the strike ahead of the later release, when compensation adds a fraction of a frame', () => {
        const frame = 1 / SAMPLE_RATE;
        const strike = on('strike', T + 0.1 * frame, 64);
        const release = off('release', T + 0.45 * frame, 62);
        const merged = mergeChannelMessages([on('old on', 1, 62), release, strike], []);

        const compensated = merged.map((event) => ({ ...event, time: event.time + 0.3 * frame }));

        const frames = framesOf(compensated);
        expect(frames).toEqual([...frames].sort((left, right) => left - right));
        expect(labels(merged)).toEqual(['old on', 'strike', 'release']);
    });
});
