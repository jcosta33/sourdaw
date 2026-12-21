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

/** The state at `atSeconds`, the registered family folded up to the frame the pass replays from (`replaysFromSeconds`). */
function chase(
    stream: readonly AudioGraphMidiChannelEvent[],
    atSeconds: number,
    replaysFromSeconds = atSeconds
): AudioGraphMidiChannelEvent[] {
    return chaseHostedChannelState({
        stream,
        atFrame: frameOf(atSeconds),
        registeredBoundaryFrame: frameOf(replaysFromSeconds),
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

    it('chases no channel mode message and folds only the reset it carries', () => {
        const channelModeMessages = Array.from({ length: 8 }, (_, offset) => cc(2, 120 + offset, 127));
        const chased = chase([cc(1, 1, 90), cc(1, 119, 91), ...channelModeMessages], 4);

        expect(chased.filter(({ message }) => message.kind === 'control-change' && message.controller >= 120)).toEqual(
            []
        );
        expect(chased).toEqual([cc(4, 1, 0), cc(4, 119, 0), cc(4, 101, 127), cc(4, 100, 127)]);
    });

    it('keeps the controller written before channel-mode messages that are not Reset All Controllers', () => {
        expect(chase([cc(1, 1, 90), cc(2, 120, 127), cc(2, 122, 127), cc(2, 123, 127)], 4)).toEqual([cc(4, 1, 90)]);
    });

    it('does not read a channel-mode message sent with value zero as a reset', () => {
        expect(chase([cc(1, 1, 90), cc(2, 120, 0), cc(2, 123, 0)], 4)).toEqual([cc(4, 1, 90)]);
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
            [cc(1, 101, 0), cc(1, 100, 0), cc(2, 6, 12), cc(3, 100, 1), cc(4, 6, 50), cc(4, 38, 7)],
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
                registeredBoundaryFrame: frameOf(4),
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

    it('does not fold a message a whole frame after the position', () => {
        expect(chase([cc(4 + 1 / SAMPLE_RATE, 64, 127)], 4)).toEqual([]);
    });
});

describe('chaseHostedChannelState — the registered family is folded up to the frame the pass replays', () => {
    const control = (controller: number, value: number): AudioGraphMidiChannelMessage => ({
        kind: 'control-change',
        controller,
        value,
    });

    it('folds every absolute controller on the position’s own frame, but no registered message there', () => {
        const stream = [cc(1, 1, 40), cc(2, 1, 90), cc(2.5, 1, 100)];

        expect(chase(stream, 2)).toEqual([cc(2, 1, 90)]);
        expect(chase([cc(2, 64, 127)], 2)).toEqual([cc(2, 64, 127)]);
        expect(messages(chase([cc(1, 101, 0), cc(1, 100, 0), cc(2, 6, 12)], 2))).toEqual([
            control(101, 0),
            control(100, 0),
        ]);
    });

    it('leaves a relative step on the position’s own frame to the pass', () => {
        const stream = [cc(1, 101, 0), cc(1, 100, 0), cc(1, 6, 2), cc(2, 96, 0)];

        expect(messages(chase(stream, 2))).toEqual([control(101, 0), control(100, 0), control(6, 2)]);
    });

    it('folds a registered message one frame before the boundary and leaves the one on it to the pass', () => {
        const oneFrameBefore = 2 - 1 / SAMPLE_RATE;
        const select = [cc(1, 101, 0), cc(1, 100, 0)];

        expect(messages(chase([...select, cc(oneFrameBefore, 6, 12)], 2))).toEqual([
            control(101, 0),
            control(100, 0),
            control(6, 12),
        ]);
        expect(messages(chase([...select, cc(oneFrameBefore, 6, 12), cc(2, 6, 99)], 2))).toEqual([
            control(101, 0),
            control(100, 0),
            control(6, 12),
        ]);
    });

    it('sends a step before the frame raw behind the bend range anchor and leaves the on-frame step to the pass', () => {
        const stream = [cc(1, 101, 0), cc(1, 100, 0), cc(1.5, 96, 0), cc(2, 96, 0)];

        expect(messages(chase(stream, 2))).toEqual([
            control(101, 0),
            control(100, 0),
            control(6, 2),
            control(38, 0),
            control(101, 0),
            control(100, 0),
            control(96, 0),
        ]);
    });

    it('folds the lead-in before the frame the pass replays from and leaves that frame to it', () => {
        const stream = [cc(1, 101, 0), cc(1, 100, 0), cc(1.5, 6, 4), cc(2, 6, 9), cc(2.5, 6, 11)];

        expect(messages(chase(stream, 1.75, 2))).toEqual([control(101, 0), control(100, 0), control(6, 4)]);
    });

    /** What the decoder holds after the chase and then every message on the frame play, and after the whole stream plays. */
    function decodedAfterChaseAndFrame(stream: AudioGraphMidiChannelEvent[], at: number, channel = 0) {
        const controllers = (events: readonly AudioGraphMidiChannelEvent[]) =>
            events.flatMap(({ channel: eventChannel, message }) => {
                if (eventChannel !== channel || message.kind !== 'control-change') {
                    return [];
                }
                return [{ controller: message.controller, value: message.value }];
            });
        const frame = stream.filter((event) => event.time === at);
        return {
            chased: decodeRegisteredParameterState([...controllers(chase(stream, at)), ...controllers(frame)]),
            continuous: decodeRegisteredParameterState(controllers(stream.filter((event) => event.time <= at))),
        };
    }

    it.each([
        {
            name: 'a Data Entry before the frame’s first select, which addresses the selection before the frame',
            stream: [cc(1, 101, 0), cc(1, 100, 0), cc(2, 6, 12), cc(2, 99, 5), cc(2, 98, 7)],
        },
        {
            name: 'a Data Entry LSB before the frame’s first select',
            stream: [cc(1, 101, 0), cc(1, 100, 0), cc(1, 6, 12), cc(2, 38, 5), cc(2, 99, 5), cc(2, 98, 7)],
        },
        {
            name: 'a Data Decrement before the frame’s first select',
            stream: [cc(1, 101, 0), cc(1, 100, 0), cc(1, 6, 12), cc(2, 97, 0), cc(2, 101, 0), cc(2, 100, 1)],
        },
        {
            name: 'a step before the frame’s first NRPN select',
            stream: [cc(1, 101, 0), cc(1, 100, 0), cc(1, 6, 10), cc(2, 96, 0), cc(2, 99, 5), cc(2, 98, 7)],
        },
        {
            name: 'a null selection before the frame',
            stream: [
                cc(1, 101, 0),
                cc(1, 100, 0),
                cc(1, 6, 10),
                cc(1.5, 101, 127),
                cc(1.5, 100, 127),
                cc(2, 6, 12),
                cc(2, 99, 5),
                cc(2, 98, 7),
            ],
        },
        {
            name: 'data between the two halves of an NRPN select',
            stream: [cc(1, 99, 1), cc(1, 98, 2), cc(1, 6, 10), cc(2, 99, 5), cc(2, 6, 40), cc(2, 98, 3)],
        },
        {
            name: 'a step between the two halves of an RPN select',
            stream: [cc(1, 101, 0), cc(1, 100, 0), cc(1, 6, 12), cc(2, 101, 0), cc(2, 96, 0), cc(2, 100, 1)],
        },
        {
            name: 'every data message after the frame’s last select',
            stream: [cc(1, 99, 1), cc(1, 98, 2), cc(1, 6, 10), cc(2, 99, 5), cc(2, 98, 3), cc(2, 6, 40)],
        },
        {
            name: 'a frame with no select',
            stream: [cc(1, 101, 0), cc(1, 100, 0), cc(1, 6, 10), cc(2, 6, 3)],
        },
        {
            name: 'a Data Entry on a fresh channel before an NRPN half',
            stream: [cc(2, 6, 12), cc(2, 99, 5), cc(2, 98, 7)],
        },
        {
            name: 'a lone NRPN LSB half over a fresh channel',
            stream: [cc(2, 6, 12), cc(2, 98, 7)],
        },
        {
            name: 'a Data Entry LSB and an NRPN MSB half on a fresh channel',
            stream: [cc(2, 38, 60), cc(2, 99, 5)],
        },
        {
            name: 'a lone RPN LSB half over a fresh channel',
            stream: [cc(2, 6, 12), cc(2, 100, 1)],
        },
        {
            name: 'a return to an NRPN whose Data Entry MSB and LSB were written before',
            stream: [cc(1, 99, 3), cc(1, 98, 4), cc(1, 6, 20), cc(1, 38, 30), cc(2, 6, 9), cc(2, 101, 0)],
        },
        {
            name: 'a return to a bend range only steps reached',
            stream: [cc(1, 101, 0), cc(1, 100, 0), cc(1, 96, 0), cc(2, 38, 10), cc(2, 101, 0)],
        },
        {
            name: 'a frame select of a parameter nothing was written to',
            stream: [cc(1, 101, 0), cc(1, 100, 0), cc(2, 6, 12), cc(2, 99, 5), cc(2, 98, 7)],
        },
        {
            name: 'a Data Entry before the frame’s first select, onto an NRPN selected before',
            stream: [cc(1, 99, 9), cc(1, 98, 4), cc(1, 6, 10), cc(2, 6, 12), cc(2, 101, 0), cc(2, 100, 0)],
        },
    ])('lands the state continuous play leaves for $name', ({ stream }) => {
        const { chased, continuous } = decodedAfterChaseAndFrame(stream, 2);

        expect(chased).toEqual(continuous);
    });

    it('lands the state continuous play leaves on each channel on its own', () => {
        const stream = [
            cc(1, 99, 1),
            cc(1, 98, 2),
            cc(1, 6, 10),
            cc(1, 101, 0, 1),
            cc(1, 100, 0, 1),
            cc(1, 6, 12, 1),
            cc(2, 99, 5, 0),
            cc(2, 6, 40, 0),
            cc(2, 98, 3, 0),
            cc(2, 99, 7, 1),
            cc(2, 98, 8, 1),
            cc(2, 6, 9, 1),
        ];

        for (const channel of [0, 1]) {
            const { chased, continuous } = decodedAfterChaseAndFrame(stream, 2, channel);
            expect(chased).toEqual(continuous);
        }
    });

    describe('the failures of the earlier rounds', () => {
        it('gives a fresh channel’s CC38 then CC99=5 the NRPN 5:0 continuous play selects', () => {
            const stream = [cc(2, 38, 60), cc(2, 99, 5)];
            const { chased, continuous } = decodedAfterChaseAndFrame(stream, 2);

            expect(continuous).toMatchObject({ kind: 'nrpn', selectedMsb: 5, selectedLsb: 0 });
            expect(chased).toEqual(continuous);
        });

        it('gives RPN 0:0 held at 5 and a frame of CC38=10 then CC101=0 the range 5.10', () => {
            const stream = [cc(1, 101, 0), cc(1, 100, 0), cc(1, 6, 5), cc(2, 38, 10), cc(2, 101, 0)];
            const { chased, continuous } = decodedAfterChaseAndFrame(stream, 2);

            expect(continuous.bendRangeSemitones).toBeCloseTo(5.1);
            expect(chased).toEqual(continuous);
        });

        it('gives RPN 0:0 selected again after its data, then CC38=60 and CC101=0 on the frame, the range 0.60', () => {
            const stream = [
                cc(1, 101, 0),
                cc(1, 100, 0),
                cc(1, 6, 5),
                cc(1.5, 101, 0),
                cc(1.5, 100, 0),
                cc(2, 38, 60),
                cc(2, 101, 0),
            ];
            const { chased, continuous } = decodedAfterChaseAndFrame(stream, 2);

            expect(continuous.bendRangeSemitones).toBeCloseTo(0.6);
            expect(chased).toEqual(continuous);
        });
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

    it('sends a pedal lift for a stored reset only when the position is at or past it, the reset’s own null select left to the pass', () => {
        const stream = [cc(1, 66, 127), cc(2, RESET, 0)];

        expect(chase(stream, 1.5)).toEqual([cc(1.5, 66, 127)]);
        expect(chase(stream, 2)).toEqual([cc(2, 66, 0)]);
        expect(chase(stream, 2.25, 2.25)).toEqual([cc(2.25, 66, 0), ...nullSelect(2.25)]);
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
