/**
 * The controller, pedal and bend state a hosted instrument holds at a position
 * (#7685).
 *
 * A locate, a play start and a loop wrap land the playhead where the stored
 * messages that set the state lie behind it. The chase is a fold of the target's
 * whole stored stream, so each case asserts what the instrument must be told at
 * the position, and what it must not: a lift the edge already pays, a
 * controller nothing has written, a pedal the stream has let go of.
 *
 * Streams come from the composition root's real controller and bend projectors
 * through `projectHostedChannelStream`, never from a hand-built list, so the
 * clip-boundary order is the order the live scheduler posts.
 */

import { describe, expect, it } from 'vitest';

import { type Track } from '#/modules/Arrangement/stores';
import {
    projectChannelBend,
    decodeRegisteredParameterState,
    projectChasedRegisteredParameters,
    projectClipControllerEvents,
} from '#/modules/MIDI/useCases';

import { type AudioGraphMidiChannelEvent, type AudioGraphMidiChannelMessage } from '../../../models/AudioGraphBackend';
import { type ResolvedClip } from '../../offlineRender/resolveTrackClipsWithComping';
import { chaseHostedChannelState } from '../chaseHostedChannelState';
import { projectHostedChannelStream } from '../projectHostedChannelStream';

const SAMPLE_RATE = 48_000;
const SECONDS_PER_BEAT = 0.5;
const beatToSeconds = (beat: number): number => beat * SECONDS_PER_BEAT;

const cc = (time: number, controller: number, value: number, channel = 0): AudioGraphMidiChannelEvent => ({
    time,
    channel,
    message: { kind: 'control-change', controller, value },
});
const bend = (time: number, value: number, channel = 0): AudioGraphMidiChannelEvent => ({
    time,
    channel,
    message: { kind: 'pitch-bend', value },
});

const frameOf = (seconds: number): number => Math.round(seconds * SAMPLE_RATE);

function chase(
    stream: readonly AudioGraphMidiChannelEvent[],
    atSeconds: number,
    includesPositionFrameSteps = true
): AudioGraphMidiChannelEvent[] {
    return chaseHostedChannelState({
        stream,
        atFrame: frameOf(atSeconds),
        includesPositionFrameSteps,
        sampleRate: SAMPLE_RATE,
        registeredParameterChase: projectChasedRegisteredParameters,
    });
}

function messages(events: readonly AudioGraphMidiChannelEvent[]): AudioGraphMidiChannelMessage[] {
    return events.map((event) => event.message);
}

describe('chaseHostedChannelState — the state in force at a position', () => {
    it.each([
        {
            name: 'a pedal held across the position is pressed again',
            stream: [cc(1, 64, 127), cc(4, 64, 0)],
            at: 2,
            expected: [{ kind: 'control-change', controller: 64, value: 127 }],
        },
        {
            name: 'a lift on the position’s own frame leaves nothing to press, and is never emitted',
            stream: [cc(1, 64, 127), cc(4, 64, 0)],
            at: 4,
            expected: [],
        },
        {
            name: 'a pedal let go before the position is neither pressed nor lifted',
            stream: [cc(1, 64, 127), cc(2, 64, 0)],
            at: 3,
            expected: [],
        },
        {
            name: 'a half sustain still holds, and sostenuto reads engaged from 64',
            stream: [cc(1, 64, 20), cc(1, 66, 63), cc(1, 66, 64, 1), cc(1, 67, 64)],
            at: 2,
            expected: [
                { kind: 'control-change', controller: 64, value: 20 },
                { kind: 'control-change', controller: 66, value: 64 },
                { kind: 'control-change', controller: 67, value: 64 },
            ],
        },
        {
            name: 'a bend mid-ramp restores the value in force',
            stream: [bend(1, 10_192), bend(2, 12_192)],
            at: 2.5,
            expected: [{ kind: 'pitch-bend', value: 12_192 }],
        },
        {
            name: 'a channel the stream bends only later is centred',
            stream: [bend(1, 10_192), bend(2, 12_192)],
            at: 0.5,
            expected: [{ kind: 'pitch-bend', value: 8192 }],
        },
        {
            name: 'a channel the stream never bends is left alone',
            stream: [cc(1, 1, 90)],
            at: 2,
            expected: [{ kind: 'control-change', controller: 1, value: 90 }],
        },
        {
            name: 'a controller first written after the position gets nothing, not a guessed default',
            stream: [cc(3, 1, 90)],
            at: 2,
            expected: [],
        },
        {
            name: 'an RPN select and its data entry come last, in the order they were written in',
            stream: [cc(0.5, 101, 0), cc(0.5, 100, 0), cc(0.5, 6, 12), cc(0.75, 1, 40)],
            at: 1,
            expected: [
                { kind: 'control-change', controller: 1, value: 40 },
                { kind: 'control-change', controller: 101, value: 0 },
                { kind: 'control-change', controller: 100, value: 0 },
                { kind: 'control-change', controller: 6, value: 12 },
            ],
        },
        {
            name: 'a data entry written before any select is no state, and the one after it is restored behind it',
            stream: [cc(0.1, 6, 3), cc(0.2, 101, 0), cc(0.3, 6, 12)],
            at: 1,
            expected: [
                { kind: 'control-change', controller: 101, value: 0 },
                { kind: 'control-change', controller: 100, value: 0 },
                { kind: 'control-change', controller: 6, value: 12 },
            ],
        },
        {
            name: 'a centred bend goes ahead of every written value',
            stream: [cc(0.5, 1, 90), bend(3, 9000, 1)],
            at: 1,
            expected: [
                { kind: 'pitch-bend', value: 8192 },
                { kind: 'control-change', controller: 1, value: 90 },
            ],
        },
        {
            name: 'values come out in the order each was last written, not first written',
            stream: [cc(0.5, 1, 90), cc(0.75, 64, 127), cc(0.9, 1, 40)],
            at: 1,
            expected: [
                { kind: 'control-change', controller: 64, value: 127 },
                { kind: 'control-change', controller: 1, value: 40 },
            ],
        },
        {
            name: 'channel pressure restores its last value',
            stream: [
                { time: 0.5, channel: 0, message: { kind: 'channel-pressure', value: 30 } },
                { time: 0.75, channel: 0, message: { kind: 'channel-pressure', value: 55 } },
            ],
            at: 1,
            expected: [{ kind: 'channel-pressure', value: 55 }],
        },
    ] satisfies readonly {
        name: string;
        stream: readonly AudioGraphMidiChannelEvent[];
        at: number;
        expected: readonly AudioGraphMidiChannelMessage[];
    }[])('$name', ({ stream, at, expected }) => {
        const chased = chase(stream, at);

        expect(messages(chased)).toEqual(expected);
        expect(chased.every((event) => event.time === at)).toBe(true);
    });

    it('keeps each channel’s state apart', () => {
        const chased = chase([cc(1, 64, 127, 0), cc(1, 64, 127, 1), cc(2, 64, 0, 1)], 3);

        expect(chased).toEqual([cc(3, 64, 127, 0)]);
    });

    it('keeps each channel’s bend and pressure apart', () => {
        const pressure = (time: number, value: number, channel: number): AudioGraphMidiChannelEvent => ({
            time,
            channel,
            message: { kind: 'channel-pressure', value },
        });
        const stream = [bend(1, 10_000, 0), bend(1, 11_000, 1), pressure(1, 90, 0), pressure(1, 70, 1)];

        expect(chase(stream, 3)).toEqual(stream.map((event) => ({ ...event, time: 3 })));
    });

    it('chases no channel mode message and keeps the controller written before them', () => {
        const chased = chase([cc(1, 1, 90), cc(2, 123, 0), cc(3, 120, 0), cc(3, 122, 127)], 4);

        expect(chased).toEqual([cc(4, 1, 90)]);
    });

    it('chases no data increment or decrement as a controller, with no parameter selected', () => {
        expect(chase([cc(1, 96, 0), cc(2, 97, 0)], 3)).toEqual([]);
    });

    it('chases a registered parameter behind its select and ends on the selection the stream left, the null included', () => {
        const chased = chase([cc(1, 101, 0), cc(1, 100, 0), cc(2, 6, 12), cc(3, 101, 127), cc(3, 100, 127)], 4);

        expect(chased.map(({ message }) => message)).toEqual([
            { kind: 'control-change', controller: 101, value: 0 },
            { kind: 'control-change', controller: 100, value: 0 },
            { kind: 'control-change', controller: 6, value: 12 },
            { kind: 'control-change', controller: 101, value: 127 },
            { kind: 'control-change', controller: 100, value: 127 },
        ]);
    });

    it('restores both datas of two registered parameters in a row, each behind its own select', () => {
        const chased = chase(
            [cc(1, 101, 0), cc(1, 100, 0), cc(2, 6, 12), cc(3, 101, 0), cc(3, 100, 1), cc(4, 6, 50), cc(4, 38, 7)],
            5
        );

        expect(chased.map(({ message }) => message)).toEqual([
            { kind: 'control-change', controller: 101, value: 0 },
            { kind: 'control-change', controller: 100, value: 0 },
            { kind: 'control-change', controller: 6, value: 12 },
            { kind: 'control-change', controller: 101, value: 0 },
            { kind: 'control-change', controller: 100, value: 1 },
            { kind: 'control-change', controller: 6, value: 50 },
            { kind: 'control-change', controller: 38, value: 7 },
        ]);
    });

    it('restores a data increment as part of the registered parameter it stepped, not as a controller', () => {
        const chased = chase([cc(1, 101, 0), cc(1, 100, 0), cc(2, 6, 2), cc(3, 96, 0), cc(3, 1, 9)], 4);

        expect(chased.map(({ message }) => message)).toEqual([
            { kind: 'control-change', controller: 1, value: 9 },
            { kind: 'control-change', controller: 101, value: 0 },
            { kind: 'control-change', controller: 100, value: 0 },
            { kind: 'control-change', controller: 6, value: 2 },
            { kind: 'control-change', controller: 96, value: 0 },
        ]);
    });

    it('chases no registered-parameter state for a caller that runs no entry chase', () => {
        const stream = [cc(1, 101, 0), cc(1, 100, 0), cc(2, 6, 12), cc(3, 1, 9)];

        expect(
            chaseHostedChannelState({
                stream,
                atFrame: frameOf(4),
                includesPositionFrameSteps: true,
                sampleRate: SAMPLE_RATE,
                registeredParameterChase: 'none',
            })
        ).toEqual([cc(4, 1, 9)]);
    });

    it('folds a message whose seconds fall one ulp after the position but round to its frame', () => {
        const position = 4;
        const justAfter = position + Number.EPSILON * 8;
        expect(justAfter).toBeGreaterThan(position);

        expect(messages(chase([cc(justAfter, 64, 127)], position))).toEqual([
            { kind: 'control-change', controller: 64, value: 127 },
        ]);
    });

    it('folds every absolute message on the position’s own frame, in an entry chase too', () => {
        const stream = [cc(1, 1, 40), cc(2, 1, 90), cc(2.5, 1, 100)];

        expect(chase(stream, 2, false)).toEqual([cc(2, 1, 90)]);
        expect(chase(stream, 2, true)).toEqual([cc(2, 1, 90)]);
        expect(chase([cc(2, 64, 127)], 2, false)).toEqual([cc(2, 64, 127)]);
        expect(chase([cc(1, 101, 0), cc(1, 100, 0), cc(2, 6, 12)], 2, false).map(({ message }) => message)).toEqual([
            { kind: 'control-change', controller: 101, value: 0 },
            { kind: 'control-change', controller: 100, value: 0 },
            { kind: 'control-change', controller: 6, value: 12 },
        ]);
    });

    it('chases a data entry on the position’s own frame behind the select written earlier, so both copies set the bend range', () => {
        const stream = [cc(1, 101, 0), cc(1, 100, 0), cc(2, 6, 12)];
        const entry = chase(stream, 2, false);
        const selectBeforeData = [
            { kind: 'control-change', controller: 101, value: 0 },
            { kind: 'control-change', controller: 100, value: 0 },
            { kind: 'control-change', controller: 6, value: 12 },
        ];

        expect(messages(entry)).toEqual(selectBeforeData);
        expect(entry.every((event) => event.time === 2)).toBe(true);
        expect(messages(chase(stream, 1.5, false))).toEqual(selectBeforeData.slice(0, 2));
    });

    it('leaves a relative step on the position’s own frame out of an entry chase, and keeps it in a wrap’s', () => {
        const stream = [cc(1, 101, 0), cc(1, 100, 0), cc(1, 6, 2), cc(2, 96, 0)];
        const steps = (events: AudioGraphMidiChannelEvent[]) =>
            messages(events).filter((message) => message.kind === 'control-change' && message.controller === 96);

        expect(steps(chase(stream, 2, false))).toEqual([]);
        expect(steps(chase(stream, 2, true))).toHaveLength(1);
    });

    it('anchors a step before the frame on a machine state that leaves the on-frame step out', () => {
        const stream = [cc(1, 101, 0), cc(1, 100, 0), cc(1.5, 96, 0), cc(2, 96, 0)];

        expect(chase(stream, 2, false).map(({ message }) => message)).toEqual([
            { kind: 'control-change', controller: 101, value: 0 },
            { kind: 'control-change', controller: 100, value: 0 },
            { kind: 'control-change', controller: 6, value: 3 },
            { kind: 'control-change', controller: 38, value: 0 },
        ]);
    });

    it('does not fold a message a whole frame after the position', () => {
        expect(chase([cc(4 + 1 / SAMPLE_RATE, 64, 127)], 4)).toEqual([]);
    });
});

describe('chaseHostedChannelState — the entry frame’s data and steps address the selection in force before it', () => {
    const control = (controller: number, value: number): AudioGraphMidiChannelMessage => ({
        kind: 'control-change',
        controller,
        value,
    });
    const selectRpnZero = [control(101, 0), control(100, 0)];
    const selectNrpn = [control(99, 5), control(98, 7)];
    const rpnZeroWithData = [cc(1, 101, 0), cc(1, 100, 0), cc(1, 6, 10)];

    it('ends on the selection before the frame when a Data Entry comes before the frame’s first select', () => {
        const stream = [...rpnZeroWithData.slice(0, 2), cc(2, 6, 12), cc(2, 99, 5), cc(2, 98, 7)];

        expect(messages(chase(stream, 2, false))).toEqual([
            ...selectRpnZero,
            control(6, 12),
            ...selectNrpn,
            ...selectRpnZero,
        ]);
    });

    it('ends on the selection before the frame when a Data Entry LSB comes before the frame’s first select', () => {
        const stream = [...rpnZeroWithData.slice(0, 2), cc(1, 6, 12), cc(2, 38, 5), cc(2, 99, 5), cc(2, 98, 7)];

        expect(messages(chase(stream, 2, false)).slice(-3)).toEqual([...selectRpnZero, control(6, 12)]);
    });

    it('ends on the selection before the frame when a Data Decrement comes before the frame’s first select', () => {
        const stream = [...rpnZeroWithData.slice(0, 2), cc(1, 6, 12), cc(2, 97, 0), cc(2, 101, 0), cc(2, 100, 1)];

        expect(messages(chase(stream, 2, false)).slice(-3)).toEqual([...selectRpnZero, control(6, 12)]);
    });

    it('ends on the selection before the frame when a step comes before the frame’s first NRPN select', () => {
        const stream = [...rpnZeroWithData, cc(2, 96, 0), cc(2, 99, 5), cc(2, 98, 7)];

        expect(messages(chase(stream, 2, false))).toEqual([
            ...selectRpnZero,
            control(6, 10),
            ...selectNrpn,
            ...selectRpnZero,
            control(6, 10),
        ]);
    });

    it('ends on the selection before the frame when a step comes before the frame’s Reset All Controllers', () => {
        const stream = [...rpnZeroWithData, cc(2, 96, 0), cc(2, 121, 0)];

        expect(messages(chase(stream, 2, false))).toEqual([
            ...selectRpnZero,
            control(6, 10),
            control(101, 127),
            control(100, 127),
            ...selectRpnZero,
            control(6, 10),
        ]);
    });

    it('ends on the null selection before the frame, the null included', () => {
        const stream = [
            ...rpnZeroWithData,
            cc(1.5, 101, 127),
            cc(1.5, 100, 127),
            cc(2, 6, 12),
            cc(2, 99, 5),
            cc(2, 98, 7),
        ];

        expect(messages(chase(stream, 2, false)).slice(-2)).toEqual([control(101, 127), control(100, 127)]);
    });

    const nullRpn = [control(101, 127), control(100, 127)];
    const nullNrpn = [control(99, 127), control(98, 127)];

    /** What the decoder holds after the chase and then the entry frame play, and after the whole stream plays. */
    function decodedAfterChaseAndFrame(stream: AudioGraphMidiChannelEvent[], at: number) {
        const controllers = (events: readonly AudioGraphMidiChannelEvent[]) =>
            events.flatMap(({ message }) =>
                message.kind === 'control-change' ? [{ controller: message.controller, value: message.value }] : []
            );
        const frame = stream.filter((event) => event.time === at);
        return {
            chased: decodeRegisteredParameterState([...controllers(chase(stream, at, false)), ...controllers(frame)]),
            continuous: decodeRegisteredParameterState(controllers(stream.filter((event) => event.time <= at))),
        };
    }

    it('ends on the Null RPN when nothing was selected before a frame whose first select half is an NRPN half', () => {
        const stream = [cc(2, 6, 12), cc(2, 99, 5), cc(2, 98, 7)];

        expect(messages(chase(stream, 2, false))).toEqual([...selectNrpn, ...nullRpn]);
    });

    it('starts a fresh channel’s lone NRPN LSB half over the Null RPN at 0', () => {
        const stream = [cc(2, 6, 12), cc(2, 98, 7)];
        const { chased, continuous } = decodedAfterChaseAndFrame(stream, 2);

        expect(messages(chase(stream, 2, false)).slice(-2)).toEqual(nullRpn);
        expect(continuous).toMatchObject({ kind: 'nrpn', selectedMsb: 0, selectedLsb: 7 });
        expect(chased).toEqual(continuous);
    });

    it('starts a fresh channel’s lone NRPN MSB half over the Null RPN at 0 after a Data Entry LSB', () => {
        const stream = [cc(2, 38, 60), cc(2, 99, 5)];
        const { chased, continuous } = decodedAfterChaseAndFrame(stream, 2);

        expect(continuous).toMatchObject({ kind: 'nrpn', selectedMsb: 5, selectedLsb: 0 });
        expect(chased).toEqual(continuous);
    });

    it('ends on the Null NRPN when nothing was selected before a frame whose first select half is an RPN half', () => {
        const stream = [cc(2, 6, 12), cc(2, 100, 1)];
        const { chased, continuous } = decodedAfterChaseAndFrame(stream, 2);

        expect(messages(chase(stream, 2, false)).slice(-2)).toEqual(nullNrpn);
        expect(continuous).toMatchObject({ kind: 'rpn', selectedMsb: 0, selectedLsb: 1 });
        expect(chased).toEqual(continuous);
    });

    it('re-sends the data of the parameter it returns to, because a select zeroes the data bytes', () => {
        const stream = [cc(1, 101, 0), cc(1, 100, 0), cc(1, 6, 5), cc(2, 38, 10), cc(2, 101, 0)];
        const { chased, continuous } = decodedAfterChaseAndFrame(stream, 2);

        expect(continuous.bendRangeSemitones).toBeCloseTo(5.1);
        expect(chased).toEqual(continuous);
        expect(messages(chase(stream, 2, false)).slice(-3)).toEqual([control(101, 0), control(100, 0), control(6, 5)]);
    });

    it('re-sends an NRPN’s Data Entry MSB and LSB behind the select it returns to', () => {
        const stream = [cc(1, 99, 3), cc(1, 98, 4), cc(1, 6, 20), cc(1, 38, 30), cc(2, 6, 9), cc(2, 101, 0)];
        const { chased, continuous } = decodedAfterChaseAndFrame(stream, 2);

        expect(messages(chase(stream, 2, false)).slice(-4)).toEqual([
            control(99, 3),
            control(98, 4),
            control(6, 20),
            control(38, 30),
        ]);
        expect(chased).toEqual(continuous);
    });

    it('re-sends a bend range only steps reached as the absolute value the fold restores', () => {
        const stream = [cc(1, 101, 0), cc(1, 100, 0), cc(1, 96, 0), cc(2, 38, 10), cc(2, 101, 0)];
        const { chased, continuous } = decodedAfterChaseAndFrame(stream, 2);

        expect(messages(chase(stream, 2, false)).slice(-4)).toEqual([
            control(101, 0),
            control(100, 0),
            control(6, 3),
            control(38, 0),
        ]);
        expect(continuous.bendRangeSemitones).toBeCloseTo(3.1);
        expect(chased).toEqual(continuous);
    });

    it('sends no data behind the select it returns to when nothing was written to it', () => {
        const stream = [cc(1, 101, 0), cc(1, 100, 0), cc(2, 6, 12), cc(2, 99, 5), cc(2, 98, 7)];

        expect(messages(chase(stream, 2, false)).slice(-2)).toEqual([control(101, 0), control(100, 0)]);
    });

    it('ends on the NRPN selected before the frame when the frame’s Data Entry comes before its first select', () => {
        const stream = [cc(1, 99, 9), cc(1, 98, 4), cc(1, 6, 10), cc(2, 6, 12), cc(2, 101, 0), cc(2, 100, 0)];

        expect(messages(chase(stream, 2, false)).slice(-3)).toEqual([control(99, 9), control(98, 4), control(6, 10)]);
    });

    it('leaves a frame that starts with a selection change, and a frame with none, as the fold gives them', () => {
        const startsWithSelect = [...rpnZeroWithData, cc(2, 99, 5), cc(2, 98, 7), cc(2, 6, 3)];
        const noSelect = [...rpnZeroWithData, cc(2, 6, 3)];

        expect(messages(chase(startsWithSelect, 2, false)).slice(-3)).toEqual([...selectNrpn, control(6, 3)]);
        expect(messages(chase(noSelect, 2, false))).toEqual([...selectRpnZero, control(6, 3)]);
    });

    it('leaves a wrap’s chase on the selection the frame leaves', () => {
        const stream = [...rpnZeroWithData, cc(2, 6, 12), cc(2, 99, 5), cc(2, 98, 7)];

        expect(messages(chase(stream, 2, true)).slice(-2)).toEqual(selectNrpn);
    });

    const heldNrpnOneTwo = [cc(1, 99, 1), cc(1, 98, 2), cc(1, 6, 10)];

    it('ends on the selection before the frame when data sits between the two halves of a select', () => {
        const stream = [...heldNrpnOneTwo, cc(2, 99, 5), cc(2, 6, 40), cc(2, 98, 3)];

        expect(messages(chase(stream, 2, false)).slice(-3)).toEqual([control(99, 1), control(98, 2), control(6, 10)]);
    });

    it('ends on the selection before the frame when a step sits between the two halves of an RPN select', () => {
        const stream = [cc(1, 101, 0), cc(1, 100, 0), cc(1, 6, 12), cc(2, 101, 0), cc(2, 96, 0), cc(2, 100, 1)];

        expect(messages(chase(stream, 2, false)).slice(-3)).toEqual([...selectRpnZero, control(6, 12)]);
    });

    it('keeps the frame’s final selection when every data message follows its last selection change', () => {
        const stream = [...heldNrpnOneTwo, cc(2, 99, 5), cc(2, 98, 3), cc(2, 6, 40)];

        expect(messages(chase(stream, 2, false)).slice(-3)).toEqual([control(99, 5), control(98, 3), control(6, 40)]);
    });

    it('decides each channel on its own frame messages and its own earlier selection', () => {
        const channelZeroDataBetweenHalves = [cc(2, 99, 5, 0), cc(2, 6, 40, 0), cc(2, 98, 3, 0)];
        const channelOneDataAfterSelect = [cc(2, 99, 7, 1), cc(2, 98, 8, 1), cc(2, 6, 9, 1)];
        const stream = [
            ...heldNrpnOneTwo,
            cc(1, 101, 0, 1),
            cc(1, 100, 0, 1),
            cc(1, 6, 12, 1),
            ...channelZeroDataBetweenHalves,
            ...channelOneDataAfterSelect,
        ];
        const chased = chase(stream, 2, false);
        const tailOf = (channel: number, count: number) =>
            messages(chased.filter((event) => event.channel === channel)).slice(-count);

        expect(tailOf(0, 3)).toEqual([control(99, 1), control(98, 2), control(6, 10)]);
        expect(tailOf(1, 3)).toEqual([control(99, 7), control(98, 8), control(6, 9)]);
    });
});

describe('chaseHostedChannelState — a stored Reset All Controllers folds into its RP-015 values', () => {
    const RESET = 121;
    const nullSelect = (time: number, channel = 0): AudioGraphMidiChannelEvent[] => [
        cc(time, 101, 127, channel),
        cc(time, 100, 127, channel),
    ];

    it('ends a position after the reset on the reset values: controller 0, pedal lifted, bend centred', () => {
        const stream = [cc(1, 64, 127), cc(1, 1, 100), bend(1.2, 10_192), cc(2, RESET, 0)];

        expect(chase(stream, 3)).toEqual([cc(3, 64, 0), cc(3, 1, 0), bend(3, 8192), ...nullSelect(3)]);
    });

    it('takes a write after the reset over the reset value', () => {
        const stream = [cc(1, 1, 100), cc(2, RESET, 0), cc(2.5, 1, 50)];

        expect(chase(stream, 3)).toEqual([cc(3, 1, 50), ...nullSelect(3)]);
    });

    it('takes a reset after the position as no reset at all', () => {
        expect(chase([cc(1, 1, 100), cc(2, RESET, 0)], 1.5)).toEqual([cc(1.5, 1, 100)]);
    });

    it('sets expression to 127 and channel pressure to 0', () => {
        const stream = [
            cc(1, 11, 20),
            { time: 1, channel: 0, message: { kind: 'channel-pressure', value: 90 } } as const,
            cc(2, RESET, 0),
        ];

        expect(chase(stream, 3)).toEqual([
            cc(3, 11, 127),
            { time: 3, channel: 0, message: { kind: 'channel-pressure', value: 0 } },
            ...nullSelect(3),
        ]);
    });

    it('leaves the exempt controllers as written', () => {
        const stream = [
            cc(1, 0, 3),
            cc(1, 32, 4),
            cc(1, 7, 100),
            cc(1, 10, 30),
            cc(1, 74, 80),
            cc(1, 91, 60),
            cc(2, RESET, 0),
        ];

        expect(chase(stream, 3)).toEqual([
            ...stream.slice(0, 6).map((event) => ({ ...event, time: 3 })),
            ...nullSelect(3),
        ]);
    });

    // The exempt bands are 70 to 79 and 91 to 95: each edge and the neighbour just outside it.
    it.each([
        { controller: 69, exempt: false },
        { controller: 70, exempt: true },
        { controller: 79, exempt: true },
        { controller: 80, exempt: false },
        { controller: 90, exempt: false },
        { controller: 91, exempt: true },
        { controller: 95, exempt: true },
    ])('takes controller $controller to its reset value only where it is not exempt: exempt is $exempt', (row) => {
        const chased = chase([cc(1, row.controller, 50), cc(2, RESET, 0)], 3);

        expect(chased).toEqual([cc(3, row.controller, row.exempt ? 50 : 0), ...nullSelect(3)]);
    });

    it('adds no entry for a controller the stream never wrote before the reset', () => {
        expect(chase([cc(2, RESET, 0)], 3)).toEqual(nullSelect(3));
    });

    it('sends one lift for a pedal pressed before two resets in a row', () => {
        const chased = chase([cc(1, 64, 127), cc(2, RESET, 0), cc(2.5, RESET, 0)], 3);

        expect(chased.filter(({ message }) => message.kind === 'control-change' && message.controller === 64)).toEqual([
            cc(3, 64, 0),
        ]);
    });

    it('sends no lift for a pedal the fold already held up', () => {
        expect(chase([cc(1, 64, 127), cc(1.5, 64, 0), cc(2, RESET, 0)], 3)).toEqual(nullSelect(3));
    });

    it('keeps the bend range data across the reset and nulls the selection', () => {
        const stream = [cc(1, 101, 0), cc(1, 100, 0), cc(1, 6, 12), cc(2, RESET, 0)];

        expect(chase(stream, 3).map(({ message }) => message)).toEqual([
            { kind: 'control-change', controller: 101, value: 0 },
            { kind: 'control-change', controller: 100, value: 0 },
            { kind: 'control-change', controller: 6, value: 12 },
            { kind: 'control-change', controller: 101, value: 127 },
            { kind: 'control-change', controller: 100, value: 127 },
        ]);
    });

    it('nulls a selection the reset finds with no data written', () => {
        expect(chase([cc(1, 101, 1), cc(1, 100, 2), cc(2, RESET, 0)], 3)).toEqual(nullSelect(3));
    });

    it('keeps a selection made after the reset', () => {
        const chased = chase([cc(2, RESET, 0), cc(2.5, 101, 0), cc(2.5, 100, 0), cc(2.6, 6, 7)], 3);

        expect(chased.map(({ message }) => message)).toEqual([
            { kind: 'control-change', controller: 101, value: 0 },
            { kind: 'control-change', controller: 100, value: 0 },
            { kind: 'control-change', controller: 6, value: 7 },
        ]);
    });

    it('leaves another channel’s state alone', () => {
        const stream = [cc(1, 1, 40, 0), cc(1, 64, 127, 0), cc(2, RESET, 0, 1)];

        expect(chase(stream, 3).filter((event) => event.channel === 0)).toEqual([cc(3, 1, 40, 0), cc(3, 64, 127, 0)]);
    });

    it('sends a pedal lift for a stored reset only when the position is at or past it', () => {
        const stream = [cc(1, 66, 127), cc(2, RESET, 0)];

        expect(chase(stream, 1.5)).toEqual([cc(1.5, 66, 127)]);
        expect(chase(stream, 2)).toEqual([cc(2, 66, 0), ...nullSelect(2)]);
    });

    it('sends no lift for a soft pedal the fold already held up', () => {
        expect(chase([cc(1, 67, 127), cc(1.5, 67, 0), cc(2, RESET, 0)], 3)).toEqual(nullSelect(3));
    });
});

describe('chaseHostedChannelState — across a clip boundary the real producer posts', () => {
    function clip(overrides: Partial<Track['clips'][number]>): ResolvedClip {
        const base: Track['clips'][number] = {
            id: 'clip',
            trackId: 'midi-1',
            name: 'clip',
            startBeat: 0,
            endBeat: 1,
            type: 'midi',
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#00ff00',
            locked: false,
            muted: false,
            ...overrides,
        };
        return {
            ...base,
            regionStartBeat: base.startBeat,
            regionEndBeat: base.endBeat,
            sourceStartBeat: base.startBeat,
        };
    }

    const START = 2 / 3;
    const BOUNDARY = START + 4 / 3;
    const OFFSET = 1 / 3;

    function streamOf(
        secondClipRows: readonly { id: string; controller: number; value: number; beat: number }[],
        clipOrder: 'first clip first' | 'second clip first' = 'first clip first'
    ) {
        const first = clip({ id: 'clip-a', startBeat: START, endBeat: BOUNDARY, midiOffsetBeats: OFFSET });
        const second = clip({ id: 'clip-b', startBeat: BOUNDARY, endBeat: BOUNDARY + 2 });
        return projectHostedChannelStream({
            clips: clipOrder === 'first clip first' ? [first, second] : [second, first],
            source: {
                ccByClipId: {
                    'clip-a': [
                        { id: 'down', controller: 64, value: 127, beat: OFFSET, channel: 0 },
                        { id: 'lift', controller: 64, value: 0, beat: OFFSET + 4 / 3, channel: 0 },
                    ],
                    'clip-b': secondClipRows.map((row) => ({ ...row, channel: 0 })),
                },
                pitchBendByClipId: {},
                projectClipControllers: projectClipControllerEvents,
                projectChannelBend,
                registeredParameterChase: 'none',
            },
            projectBeatToSeconds: beatToSeconds,
            sampleRate: SAMPLE_RATE,
        });
    }

    it.each(['first clip first', 'second clip first'] as const)(
        'holds the pedal the next clip presses on its head, with the clips listed %s',
        (clipOrder) => {
            const stream = streamOf([{ id: 'head', controller: 64, value: 127, beat: 0 }], clipOrder);

            expect(messages(chase(stream, beatToSeconds(BOUNDARY)))).toEqual([
                { kind: 'control-change', controller: 64, value: 127 },
            ]);
        }
    );

    it('chases no sustain at all where the next clip holds none', () => {
        const stream = streamOf([{ id: 'mod', controller: 1, value: 50, beat: 0 }]);

        expect(messages(chase(stream, beatToSeconds(BOUNDARY)))).toEqual([
            { kind: 'control-change', controller: 1, value: 50 },
        ]);
    });
});
