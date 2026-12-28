import { describe, expect, it } from 'vitest';

import {
    midiFragmentWindowEntry,
    positiveLoopModulo,
    resolveClipLoopPassGrid,
    resolveLoopedOffsetBeats,
} from '#/utils/clipLoopOrigin';

import { type MidiCC } from '../../../models/MidiNote';
import { getGrooveProjection } from '../../grooveTemplates/getGrooveProjection';
import { projectClipControllerEvents } from '../projectClipControllerEvents';
import { projectClipControllerEventsWithProvenance } from '../projectClipControllerEventsWithProvenance';

function controller(id: string, beat: number, value: number, cc = 64, channel = 0): MidiCC {
    return { id, controller: cc, value, beat, channel };
}

function placed(events: readonly MidiCC[]): { beat: number; value: number }[] {
    return events.map((event) => ({ beat: event.beat, value: event.value }));
}

describe('projectClipControllerEvents', () => {
    it('reports source, carried and closing controller provenance without changing playback rows', () => {
        const input = {
            controlChanges: [controller('a', 0, 127), controller('b', 2, 127), controller('c', 5, 0)],
            clip: { startBeat: 4, endBeat: 8, midiOffsetBeats: 1 },
            fromBeat: 4,
            toBeat: 9,
        };
        expect(projectClipControllerEventsWithProvenance(input)).toEqual([
            expect.objectContaining({ id: 'a', beat: 4, sourceBeat: 0, origin: 'carried' }),
            expect.objectContaining({ id: 'b', beat: 5, sourceBeat: 2, origin: 'source' }),
            expect.objectContaining({ id: 'c', beat: 8, sourceBeat: 5, origin: 'closing' }),
        ]);
        expect(placed(projectClipControllerEvents(input))).toEqual([
            { beat: 4, value: 127 },
            { beat: 5, value: 127 },
            { beat: 8, value: 0 },
        ]);
    });

    it('begins a clip from the value in force at its content offset and places the moves past it', () => {
        // Clip at 4 plays content from beat 1, so content 0 (pedal down) is in force
        // when the clip starts and is carried to the clip start; content 2 and 3
        // land at 4 + (2 - 1) and 4 + (3 - 1).
        const events = projectClipControllerEvents({
            controlChanges: [controller('a', 0, 127), controller('b', 2, 0), controller('c', 3, 127)],
            clip: { startBeat: 4, endBeat: 8, midiOffsetBeats: 1 },
            fromBeat: 4,
            toBeat: 8,
        });

        expect(placed(events)).toEqual([
            { beat: 4, value: 127 },
            { beat: 5, value: 0 },
            { beat: 6, value: 127 },
        ]);
    });

    it('repeats a looped clip moves at each iteration start plus the content beat', () => {
        const events = projectClipControllerEvents({
            controlChanges: [controller('a', 0.5, 127), controller('b', 1.5, 0)],
            clip: { startBeat: 4, endBeat: 8, midiOffsetBeats: 0, loopEnabled: true, loopLength: 2 },
            fromBeat: 4,
            toBeat: 8,
        });

        expect(placed(events)).toEqual([
            { beat: 4.5, value: 127 },
            { beat: 5.5, value: 0 },
            { beat: 6.5, value: 127 },
            { beat: 7.5, value: 0 },
        ]);
    });

    it('starts every loop pass from the value in force at the pass head', () => {
        // Visible content is [1, 3). The pedal went down at content 0, before the
        // visible span, so each pass opens with it down and then replays its own moves.
        const events = projectClipControllerEvents({
            controlChanges: [controller('a', 0, 127), controller('b', 1.5, 0), controller('c', 2.5, 127)],
            clip: { startBeat: 4, endBeat: 8, midiOffsetBeats: 1, loopEnabled: true, loopLength: 2 },
            fromBeat: 4,
            toBeat: 8,
        });

        expect(placed(events)).toEqual([
            { beat: 4, value: 127 },
            { beat: 4.5, value: 0 },
            { beat: 5.5, value: 127 },
            { beat: 6, value: 127 },
            { beat: 6.5, value: 0 },
            { beat: 7.5, value: 127 },
        ]);
    });

    it('emits each move once across the two windows either side of a transport loop seam', () => {
        const controlChanges = [controller('late', 3.75, 127), controller('early', 0.25, 0)];
        const clip = { startBeat: 0, endBeat: 4 };

        const beforeSeam = projectClipControllerEvents({ controlChanges, clip, fromBeat: 3.5, toBeat: 4 });
        const afterSeam = projectClipControllerEvents({ controlChanges, clip, fromBeat: 0, toBeat: 0.5 });

        expect(beforeSeam.map((event) => event.id)).toEqual(['late']);
        expect(afterSeam.map((event) => event.id)).toEqual(['early']);
    });

    it('owns a move on a window boundary in the window that opens at it', () => {
        const controlChanges = [controller('on-boundary', 4, 127)];
        const clip = { startBeat: 0, endBeat: 8 };

        expect(projectClipControllerEvents({ controlChanges, clip, fromBeat: 0, toBeat: 4 })).toEqual([]);
        expect(
            projectClipControllerEvents({ controlChanges, clip, fromBeat: 4, toBeat: 8 }).map((event) => event.id)
        ).toEqual(['on-boundary']);
    });

    it('leaves the carry at a window opening mid-clip to the transport', () => {
        const events = projectClipControllerEvents({
            controlChanges: [controller('a', 0, 127)],
            clip: { startBeat: 0, endBeat: 8 },
            fromBeat: 4,
            toBeat: 8,
        });

        expect(events).toEqual([]);
    });

    it('marks every move that is not on the closing line as an ordinary move', () => {
        const events = projectClipControllerEvents({
            controlChanges: [controller('down', 0, 127), controller('mid', 2, 0)],
            clip: { startBeat: 4, endBeat: 8 },
            fromBeat: 4,
            toBeat: 8,
        });

        expect(events.map((event) => event.closesClip)).toEqual([false, false]);
    });

    describe('with a move stored on the closing line of a clip that does not loop', () => {
        // The reported case: a sustained phrase from beat 1 to beat 5 whose pedal is lifted on the final bar line.
        const lane = [controller('down', 0, 127), controller('lift', 4, 0)];
        const clip = { startBeat: 1, endBeat: 5 };

        it('lifts the pedal on the clip end', () => {
            const events = projectClipControllerEvents({ controlChanges: lane, clip, fromBeat: 0, toBeat: 8 });

            expect(events.map(({ beat, value, closesClip }) => ({ beat, value, closesClip }))).toEqual([
                { beat: 1, value: 127, closesClip: false },
                { beat: 5, value: 0, closesClip: true },
            ]);
        });

        it('owns the lift in the window that closes on the clip end, not in the one that opens there', () => {
            const closing = projectClipControllerEvents({ controlChanges: lane, clip, fromBeat: 3, toBeat: 5 });
            const opening = projectClipControllerEvents({ controlChanges: lane, clip, fromBeat: 5, toBeat: 7 });
            const spanning = projectClipControllerEvents({ controlChanges: lane, clip, fromBeat: 4.5, toBeat: 5.5 });

            expect(closing.map((event) => event.id)).toEqual(['lift']);
            expect(opening).toEqual([]);
            expect(spanning.map((event) => event.id)).toEqual(['lift']);
        });

        it('places the lift on exactly the clip end however its beat rounds against a non-dyadic start', () => {
            const thirdsClip = { startBeat: 2 / 3, endBeat: 2 / 3 + 4 / 3, midiOffsetBeats: 1 / 3 };
            const events = projectClipControllerEvents({
                controlChanges: [controller('down', 1 / 3, 127), controller('lift', 1 / 3 + 4 / 3, 0)],
                clip: thirdsClip,
                fromBeat: 0,
                toBeat: 4,
            });

            expect(events.at(-1)).toMatchObject({ id: 'lift', beat: thirdsClip.endBeat, closesClip: true });
        });
    });

    describe('with a row on the closing line that is not a switch release', () => {
        it('plays no pedal press where a comp cut ends a take on it', () => {
            // Take 1 re-presses the pedal on beat 4 for its next phrase, and the comp cuts to a
            // take 2 with no pedal rows there: the press would hold the pedal down until stop.
            const take1Slice = { startBeat: 0, endBeat: 4 };
            const events = projectClipControllerEvents({
                controlChanges: [controller('down', 0, 127), controller('lift', 3, 0), controller('re-press', 4, 127)],
                clip: take1Slice,
                fromBeat: 0,
                toBeat: 8,
            });

            expect(events.map(({ id, beat, value }) => [id, beat, value])).toEqual([
                ['down', 0, 127],
                ['lift', 3, 0],
            ]);
        });

        it('plays no pedal press where a trim moves the clip end onto it', () => {
            const lane = [
                controller('down', 0, 127),
                controller('lift', 2, 0),
                controller('down-again', 4, 127),
                controller('lift-again', 6, 0),
            ];
            const events = projectClipControllerEvents({
                controlChanges: lane,
                clip: { startBeat: 8, endBeat: 12 },
                fromBeat: 0,
                toBeat: 16,
            });

            expect(events.map(({ id, beat }) => [id, beat])).toEqual([
                ['down', 8],
                ['lift', 10],
            ]);
        });

        it.each([
            ['a mod-wheel row', controller('mod', 4, 0, 1)],
            ['an expression row', controller('expression', 4, 0, 11)],
            ['a sostenuto press', controller('sostenuto', 4, 64, 66)],
        ])('plays %s on the closing line nowhere, while a lift beside it still plays', (_kind, row) => {
            const events = projectClipControllerEvents({
                controlChanges: [controller('down', 0, 127), row, controller('lift', 4, 0)],
                clip: { startBeat: 0, endBeat: 4 },
                fromBeat: 0,
                toBeat: 8,
            });

            expect(events.map(({ id, beat, closesClip }) => [id, beat, closesClip])).toEqual([
                ['down', 0, false],
                ['lift', 4, true],
            ]);
        });

        it('plays a sostenuto or una corda release on the closing line, below the latch threshold', () => {
            const events = projectClipControllerEvents({
                controlChanges: [controller('sostenuto-off', 4, 63, 66), controller('una-corda-off', 4, 0, 67)],
                clip: { startBeat: 0, endBeat: 4 },
                fromBeat: 0,
                toBeat: 8,
            });

            expect(events.map(({ id, closesClip }) => [id, closesClip])).toEqual([
                ['sostenuto-off', true],
                ['una-corda-off', true],
            ]);
        });

        it.each([
            ['a portamento release', 'portamento-off', 65],
            ['a legato release', 'legato-off', 68],
            ['a hold 2 release', 'hold-2-off', 69],
        ])('plays %s on the closing line, below the latch threshold', (_kind, id, cc) => {
            // Portamento, legato and hold 2 are not pedals, so their closing-line
            // releases are admitted only through the switch-controller fallthrough,
            // which reaches the whole way to CC69 — sostenuto and una corda sit on
            // the same fallthrough and are pinned above.
            const events = projectClipControllerEvents({
                controlChanges: [controller(id, 4, 0, cc)],
                clip: { startBeat: 0, endBeat: 4 },
                fromBeat: 0,
                toBeat: 8,
            });

            expect(events.map(({ id: eventId, beat, closesClip }) => [eventId, beat, closesClip])).toEqual([
                [id, 4, true],
            ]);
        });

        it.each([
            ['a half sustain', 63],
            ['the lightest partial sustain', 1],
        ])('plays %s on the closing line nowhere, while a full lift beside it still plays', (_kind, value) => {
            // Sustain is a continuous position, not an on/off switch: only value 0 lifts it,
            // so a partial sustain on the final line is dropped like every other row — it
            // would leave the pedal partly down for whatever follows the clip.
            const events = projectClipControllerEvents({
                controlChanges: [controller('down', 0, 127), controller('partial', 4, value), controller('lift', 4, 0)],
                clip: { startBeat: 0, endBeat: 4 },
                fromBeat: 0,
                toBeat: 8,
            });

            expect(events.map(({ id, beat, closesClip }) => [id, beat, closesClip])).toEqual([
                ['down', 0, false],
                ['lift', 4, true],
            ]);
        });

        it('keeps a half sustain stored inside the clip an ordinary move', () => {
            const events = projectClipControllerEvents({
                controlChanges: [controller('down', 0, 127), controller('half', 2, 63)],
                clip: { startBeat: 0, endBeat: 4 },
                fromBeat: 0,
                toBeat: 8,
            });

            expect(events.map(({ id, beat, value, closesClip }) => [id, beat, value, closesClip])).toEqual([
                ['down', 0, 127, false],
                ['half', 2, 63, false],
            ]);
        });
    });

    it('carries each controller lane on each channel independently', () => {
        const events = projectClipControllerEvents({
            controlChanges: [
                controller('sustain', 0, 127, 64),
                controller('wheel', 0, 30, 1),
                controller('other-channel', 0, 90, 64, 1),
                controller('later', 2, 0, 64),
            ],
            clip: { startBeat: 4, endBeat: 8, midiOffsetBeats: 1 },
            fromBeat: 4,
            toBeat: 8,
        });

        expect(
            events.map((event) => ({
                beat: event.beat,
                controller: event.controller,
                channel: event.channel,
                value: event.value,
            }))
        ).toEqual([
            { beat: 4, controller: 64, channel: 0, value: 127 },
            { beat: 4, controller: 1, channel: 0, value: 30 },
            { beat: 4, controller: 64, channel: 1, value: 90 },
            { beat: 5, controller: 64, channel: 0, value: 0 },
        ]);
    });

    it('plays a move on the clip closing line at the clip end, drops moves past it, and returns nothing for an empty lane', () => {
        expect(
            projectClipControllerEvents({
                controlChanges: [controller('past-end', 4.5, 127), controller('closing', 4, 0)],
                clip: { startBeat: 0, endBeat: 4 },
                fromBeat: 0,
                toBeat: 8,
            })
        ).toEqual([{ ...controller('closing', 4, 0), closesClip: true }]);
        expect(
            projectClipControllerEvents({
                controlChanges: [],
                clip: { startBeat: 0, endBeat: 4 },
                fromBeat: 0,
                toBeat: 4,
            })
        ).toEqual([]);
    });

    describe('with a move stored on the closing line of the loop', () => {
        const PASSES = 4;

        function pedalEvents(loop: { start: number; length: number; offset?: number }, closingBeat?: number) {
            const midiOffsetBeats = loop.offset ?? 0;
            const endBeat = loop.start + PASSES * loop.length;
            const events = projectClipControllerEvents({
                controlChanges: [
                    controller('down', midiOffsetBeats, 127),
                    controller('lift', closingBeat ?? midiOffsetBeats + loop.length, 0),
                ],
                clip: { startBeat: loop.start, endBeat, midiOffsetBeats, loopEnabled: true, loopLength: loop.length },
                fromBeat: loop.start - 1,
                toBeat: endBeat + 1,
            });
            return { events, midiOffsetBeats };
        }

        it.each([
            { start: 1 / 3, length: 2 },
            { start: 1 / 6, length: 1 },
            { start: 2 / 3, length: 4 },
            { start: 0, length: 4 / 3 },
        ])(
            'holds the pedal down at every pass head of a loop of $length from $start and lifts it on the clip end',
            (loop) => {
                const { events } = pedalEvents(loop);

                expect(events.map((event) => event.value)).toEqual([127, 127, 127, 127, 0]);
                for (const [pass, event] of events.slice(0, PASSES).entries()) {
                    expect(event.beat).toBeCloseTo(loop.start + pass * loop.length, 9);
                }
                expect(events.at(-1)!.beat).toBe(loop.start + PASSES * loop.length);
            }
        );

        it('plays the closing-line move on the clip end only, never on an inner seam, across non-dyadic starts, lengths and offsets', () => {
            const starts = [0, 1 / 3, 1 / 6, 2 / 3, 0.1, 7 / 3, 1000 / 3, 12345.1];
            const lengths = [1, 2, 4, 4 / 3, 0.7, 1 / 3, 5 / 6];
            const offsets = [0, 1 / 3, 0.1];
            let swept = 0;
            for (const start of starts) {
                for (const length of lengths) {
                    for (const offset of offsets) {
                        const { events } = pedalEvents({ start, length, offset });
                        const label = `start ${start}, loop ${length}, offset ${offset}`;
                        expect(
                            events.map(({ value, closesClip }) => [value, closesClip]),
                            label
                        ).toEqual([
                            [127, false],
                            [127, false],
                            [127, false],
                            [127, false],
                            [0, true],
                        ]);
                        expect(events.at(-1)!.beat, label).toBe(start + PASSES * length);
                        swept++;
                    }
                }
            }
            expect(swept).toBe(starts.length * lengths.length * offsets.length);
        });

        it('plays the closing-line move of a clip that does not loop on its end', () => {
            const events = projectClipControllerEvents({
                controlChanges: [controller('down', 0, 127), controller('lift', 4 / 3, 0)],
                clip: { startBeat: 2 / 3, endBeat: 2 / 3 + 4 / 3, loopEnabled: false },
                fromBeat: 0,
                toBeat: 4,
            });

            expect(events.map((event) => event.value)).toEqual([127, 0]);
            expect(events.at(-1)!.beat).toBe(2 / 3 + 4 / 3);
        });

        it('plays a move on the closing line of a trimmed final pass on the clip end', () => {
            // Two and a half passes of a two-beat loop: the clip ends one beat into the third pass,
            // so the content beat one past the offset is that pass's closing line, and an inner pass
            // plays the same row mid-pass.
            const events = projectClipControllerEvents({
                controlChanges: [controller('down', 0, 127), controller('mid', 1, 0)],
                clip: { startBeat: 0, endBeat: 5, loopEnabled: true, loopLength: 2 },
                fromBeat: 0,
                toBeat: 8,
            });

            expect(events.map(({ beat, value, closesClip }) => [beat, value, closesClip])).toEqual([
                [0, 127, false],
                [1, 0, false],
                [2, 127, false],
                [3, 0, false],
                [4, 127, false],
                [5, 0, true],
            ]);
        });

        it('still plays a move that sits just inside the loop end on every pass', () => {
            const loop = { start: 1 / 3, length: 2 };
            const { events } = pedalEvents(loop, loop.length - 1e-6);

            expect(events.map((event) => event.value)).toEqual([127, 0, 127, 0, 127, 0, 127, 0]);
            expect(events[1]!.beat).toBeCloseTo(loop.start + loop.length - 1e-6, 9);
        });
    });

    describe('across back-to-back scheduler windows on non-dyadic clips', () => {
        const STEPS = [0.25, 1 / 3, 1];
        const STARTS = [2 / 3, 1 / 3, 1 / 7, 7 / 3];
        const OFFSETS = [0, 1 / 7, 1 / 3, 0.25];
        const LOOPS = [2, 1, 4 / 3, 1 / 3];
        const PASS_BEATS = 8;

        type Clip = Parameters<typeof projectClipControllerEvents>[0]['clip'];

        function clipOf(start: number, offset: number, loop: number, length = PASS_BEATS): Clip {
            return {
                startBeat: start,
                endBeat: start + length,
                midiOffsetBeats: offset,
                loopEnabled: true,
                loopLength: loop,
            };
        }

        /** What a scheduler stepping `[a, a + step)` from `origin` hands the controller projection, window by window. */
        function steppedEvents(controlChanges: readonly MidiCC[], clip: Clip, step: number, origin: number) {
            const events: ReturnType<typeof projectClipControllerEvents> = [];
            let from = origin;
            while (from < clip.endBeat + 2 * step) {
                const to = from + step;
                events.push(...projectClipControllerEvents({ controlChanges, clip, fromBeat: from, toBeat: to }));
                from = to;
            }
            return events;
        }

        function wholeClip(controlChanges: readonly MidiCC[], clip: Clip) {
            return projectClipControllerEvents({
                controlChanges,
                clip,
                fromBeat: clip.startBeat - 1,
                toBeat: clip.endBeat + 1,
            });
        }

        it('loses no head row at the window boundary on the clip start', () => {
            const controlChanges = [controller('down', 1 / 7, 127)];
            const clip = clipOf(2 / 3, 1 / 7, 2);

            const before = projectClipControllerEvents({ controlChanges, clip, fromBeat: 0, toBeat: 2 / 3 });
            const after = projectClipControllerEvents({ controlChanges, clip, fromBeat: 2 / 3, toBeat: 1 });

            expect(before.length + after.length).toBe(1);
        });

        it('emits every pass head row exactly once in any chain of windows', () => {
            let swept = 0;
            for (const start of STARTS) {
                for (const offset of OFFSETS) {
                    for (const loop of LOOPS) {
                        const controlChanges = [controller('down', offset, 127)];
                        const clip = clipOf(start, offset, loop);
                        const expected = wholeClip(controlChanges, clip).map((event) => event.beat);
                        expect(expected).toHaveLength(Math.ceil(PASS_BEATS / loop));
                        for (const step of STEPS) {
                            for (const origin of [0, start - step, start - 2 * step]) {
                                const emitted = steppedEvents(controlChanges, clip, step, origin).map(
                                    (event) => event.beat
                                );
                                expect(
                                    emitted.sort((left, right) => left - right),
                                    `start ${start}, offset ${offset}, loop ${loop}, step ${step}, origin ${origin}`
                                ).toEqual(expected);
                                swept++;
                            }
                        }
                    }
                }
            }
            expect(swept).toBe(STARTS.length * OFFSETS.length * LOOPS.length * STEPS.length * 3);
        });

        it('emits the closing-line move exactly once, on the clip end, in any chain of windows', () => {
            let swept = 0;
            for (const start of STARTS) {
                for (const offset of OFFSETS) {
                    for (const loop of LOOPS) {
                        const controlChanges = [controller('down', offset, 127), controller('lift', offset + loop, 0)];
                        const clip = clipOf(start, offset, loop);
                        for (const step of STEPS) {
                            for (const origin of [0, start - step, start - 2 * step]) {
                                const closing = steppedEvents(controlChanges, clip, step, origin).filter(
                                    (event) => event.closesClip
                                );
                                expect(
                                    closing.map(({ id, beat }) => [id, beat]),
                                    `start ${start}, offset ${offset}, loop ${loop}, step ${step}, origin ${origin}`
                                ).toEqual([['lift', clip.endBeat]]);
                                swept++;
                            }
                        }
                    }
                }
            }
            expect(swept).toBe(STARTS.length * OFFSETS.length * LOOPS.length * STEPS.length * 3);
        });

        it('lets go of a held pedal on a trimmed loop and leaves nothing on the clip end', () => {
            const controlChanges = [controller('press', 0, 127), controller('lift', 0.6, 0)];
            const clip: Clip = {
                startBeat: 2 / 3,
                endBeat: 2,
                midiOffsetBeats: 0.5,
                loopEnabled: true,
                loopLength: 1 / 3,
            };

            expect(projectClipControllerEvents({ controlChanges, clip, fromBeat: 2, toBeat: 3 })).toEqual([]);
        });

        it('places no event at or after the clip end on any window of a trimmed loop', () => {
            let swept = 0;
            for (const start of STARTS) {
                for (const offset of OFFSETS) {
                    for (const loop of LOOPS) {
                        for (const length of [2, 3.5, 5]) {
                            const controlChanges = [controller('press', 0, 127), controller('lift', offset + 1e-4, 0)];
                            const clip = clipOf(start, offset, loop, length);
                            for (const step of STEPS) {
                                const events = steppedEvents(controlChanges, clip, step, start - step);
                                const late = events.filter((event) => event.beat >= clip.endBeat - 1e-9);
                                expect(
                                    late,
                                    `start ${start}, offset ${offset}, loop ${loop}, length ${length}, step ${step}`
                                ).toEqual([]);
                                expect(events.at(-1)?.value, 'the sustain ends released').toBe(0);
                                swept++;
                            }
                        }
                    }
                }
            }
            expect(swept).toBe(STARTS.length * OFFSETS.length * LOOPS.length * 3 * STEPS.length);
        });

        it('still plays the head row of a genuine short final pass', () => {
            const controlChanges = [controller('down', 0, 127)];
            const clip: Clip = {
                startBeat: 0,
                endBeat: 4 + 1e-6,
                midiOffsetBeats: 0,
                loopEnabled: true,
                loopLength: 2,
            };

            const events = projectClipControllerEvents({ controlChanges, clip, fromBeat: 0, toBeat: 8 });

            expect(events.map((event) => event.beat)).toEqual([0, 2, 4]);
        });
    });

    describe('with the loop window anchored across a start trim (#5198)', () => {
        type Clip = Parameters<typeof projectClipControllerEvents>[0]['clip'];

        // Loop [0,4) anchored at 0, then the start trimmed to 2: the offset
        // advanced with the trim, so the anchored region is content [0, 4),
        // entered two beats in — the pass head plays content [2, 4) and the
        // region head wraps onto the pass tail.
        const clip: Clip = {
            startBeat: 2,
            endBeat: 10,
            midiOffsetBeats: 2,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
        };

        it('plays the region head at the wrapped phase, and leaves a press stored past the region end dry', () => {
            const events = projectClipControllerEvents({
                controlChanges: [
                    controller('region-head-press', 0.5, 127),
                    controller('in-window', 3, 64),
                    // Stored past the region end: the sliding per-pass window
                    // kept firing it at the wrapped head's phase, a stuck
                    // pedal. The anchored law plays it dry.
                    controller('past-region-press', 4.5, 127),
                ],
                clip,
                fromBeat: 0,
                toBeat: 12,
            });

            expect(placed(events)).toEqual([
                // Each pass opens with the region-head press in force at its head...
                { beat: 2, value: 127 },
                { beat: 3, value: 64 },
                // ...and the press itself sounds where the note at content 0.5
                // sounds, the pass tail's wrapped phase.
                { beat: 4.5, value: 127 },
                { beat: 6, value: 127 },
                { beat: 7, value: 64 },
                { beat: 8.5, value: 127 },
            ]);
            expect(events.some((event) => event.id === 'past-region-press')).toBe(false);
        });

        it('wraps the region head onto the same phase the note window plays it at', () => {
            const straightProjection = getGrooveProjection({ templates: [], assignments: [] });
            // The note passes open on the anchor's seams (0, 4, 8); the first
            // opens before the trimmed head, which cuts the note it places at 0.5.
            const { firstPassStartBeat, passCount } = resolveClipLoopPassGrid({
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
                loopOriginBeat: clip.loopOriginBeat,
                loopEnabled: true,
                loopLengthBeats: 4,
                iterationCount: 2,
            });
            const wrappedNoteBeats = Array.from({ length: passCount }, (_, pass) => pass).flatMap((pass) =>
                straightProjection
                    .projectClipMidiEvents({
                        events: [{ id: 'note-at-region-head', startBeat: 0.5, duration: 1, velocity: 100 }],
                        clipId: 'clip-1',
                        clipStartBeat: clip.startBeat,
                        clipEndBeat: clip.endBeat,
                        iterationStartBeat: firstPassStartBeat + pass * 4,
                        loopLengthBeats: 4,
                        midiOffsetBeats: clip.midiOffsetBeats ?? 0,
                        loopEnabled: true,
                        loopOriginBeat: clip.loopOriginBeat,
                    })
                    .map((event) => event.startBeat)
            );
            const pressBeats = projectClipControllerEvents({
                controlChanges: [controller('region-head-press', 0.5, 127)],
                clip,
                fromBeat: 0,
                toBeat: 12,
            })
                // The pass-head carries sit exactly on a pass head; the press
                // replays sit at the wrapped phase.
                .filter((event) => (event.beat - clip.startBeat) % 4 !== 0)
                .map((event) => event.beat);

            expect(pressBeats).toEqual(wrappedNoteBeats);
        });

        it('owns the wrapped head in the scheduler window that holds it, once', () => {
            const before = projectClipControllerEvents({
                controlChanges: [controller('region-head-press', 0.5, 127)],
                clip,
                fromBeat: 4,
                toBeat: 5,
            });
            const after = projectClipControllerEvents({
                controlChanges: [controller('region-head-press', 0.5, 127)],
                clip,
                fromBeat: 5,
                toBeat: 6,
            });

            expect(placed(before)).toEqual([{ beat: 4.5, value: 127 }]);
            expect(after).toEqual([]);
        });

        it('lifts the pedal on the clip end when the closing pass ends on its wrapped head (#5528)', () => {
            // The lift at content 2 is the region entry: the closing pass
            // reaches it only through its wrapped head window, whose end is
            // the clip end, so the lift is that window's closing line.
            // Dropping it leaves the press at content 1 — replaying at 9 on
            // the last pass — holding the pedal down past the clip end.
            const events = projectClipControllerEvents({
                controlChanges: [controller('press', 1, 127), controller('lift', 2, 0)],
                clip,
                fromBeat: 0,
                toBeat: 12,
            });

            expect(events.map(({ beat, value, closesClip }) => [beat, value, closesClip])).toEqual([
                [2, 0, false],
                [5, 127, false],
                [6, 0, false],
                [9, 127, false],
                [10, 0, true],
            ]);
        });
    });

    describe('with a looping clip whose head is cut a loop or more past its anchor', () => {
        type Clip = Parameters<typeof projectClipControllerEvents>[0]['clip'];

        // The uncut source: loop [0, 4) of content anchored at timeline 1 and
        // first trimmed to 3, so it plays content 2 at timeline 3. Its pass
        // grid wraps at timeline 5, 9, 13 and 17.
        const uncut: Clip = {
            startBeat: 3,
            endBeat: 19,
            midiOffsetBeats: 2,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 1,
        };

        /** Delete Time over `[fragmentStartBeat, cutBeat)`, or a split's right fragment when they are equal. */
        function cutHead(clip: Clip & { type: 'midi' }, cutBeat: number, fragmentStartBeat: number): Clip {
            return {
                ...clip,
                ...midiFragmentWindowEntry(clip, cutBeat, fragmentStartBeat),
                startBeat: fragmentStartBeat,
                endBeat: clip.endBeat - (cutBeat - fragmentStartBeat),
            };
        }

        /** `trimClipStart`: the anchor stays, the offset wraps into the loop and the rows shift by the wrap. */
        function trimStart(clip: Clip, rows: readonly MidiCC[], startBeat: number): { clip: Clip; rows: MidiCC[] } {
            const rawOffsetBeats = (clip.midiOffsetBeats ?? 0) + (startBeat - clip.startBeat);
            const midiOffsetBeats = resolveLoopedOffsetBeats({
                offsetBeats: rawOffsetBeats,
                loopEnabled: true,
                clipDurationBeats: clip.endBeat - startBeat,
                configuredLoopLengthBeats: clip.loopLength,
            });
            return {
                clip: { ...clip, startBeat, midiOffsetBeats },
                rows: rows.map((row) => ({
                    ...row,
                    beat: row.beat + midiOffsetBeats - rawOffsetBeats,
                })),
            };
        }

        /** The value each controller lane holds at `beat`, after every move the clip plays up to and on it. */
        function inForceAt(controlChanges: readonly MidiCC[], clip: Clip, beat: number): Record<string, number> {
            const moves = projectClipControllerEvents({
                controlChanges,
                clip,
                fromBeat: clip.startBeat,
                toBeat: clip.endBeat + 1,
            });
            return Object.fromEntries(
                moves
                    .filter((move) => move.beat <= beat)
                    .map((move) => [`${move.channel}:${move.controller}`, move.value])
            );
        }

        function headMoves(controlChanges: readonly MidiCC[], clip: Clip): { controller: number; value: number }[] {
            return projectClipControllerEvents({
                controlChanges,
                clip,
                fromBeat: clip.startBeat,
                toBeat: clip.endBeat,
            })
                .filter((move) => move.beat === clip.startBeat)
                .map(({ controller, value }) => ({ controller, value }));
        }

        const pressThenLift = [controller('press', 1, 127), controller('lift', 3.5, 0)];

        it('begins a head excised mid-pass with the lift the previous pass left in force', () => {
            // Delete Time over [1, 9.5): timeline 9.5 is content 0.5 of the
            // uncut loop, after the lift at 3.5 of the pass before and before
            // this pass's press at 1, so the pedal is up there.
            const trimmed = cutHead({ ...uncut, type: 'midi' }, 9.5, 1);

            expect(inForceAt(pressThenLift, uncut, 9.5)).toEqual({ '0:64': 0 });
            expect(headMoves(pressThenLift, trimmed)).toEqual([{ controller: 64, value: 0 }]);
        });

        it('holds what the uncut clip holds at every beat after the cut, for a split and a start trim alike', () => {
            const rows = [...pressThenLift, controller('expression', 2.75, 90, 11)];
            const cutBeat = 9.5;
            const shapes = [
                { name: 'head excised', shiftBeats: 8.5, clip: cutHead({ ...uncut, type: 'midi' }, cutBeat, 1), rows },
                {
                    name: 'split right fragment',
                    shiftBeats: 0,
                    clip: cutHead({ ...uncut, type: 'midi' }, cutBeat, cutBeat),
                    rows,
                },
                { name: 'start trimmed', shiftBeats: 0, ...trimStart(uncut, rows, cutBeat) },
            ];
            const uncutBeats = [9.5, 9.6, 10.3, 11.1, 12.7, 13.9, 16.35, 18.2];

            for (const shape of shapes) {
                for (const beat of uncutBeats) {
                    expect({
                        shape: shape.name,
                        beat,
                        held: inForceAt(shape.rows, shape.clip, beat - shape.shiftBeats),
                    }).toEqual({
                        shape: shape.name,
                        beat,
                        held: inForceAt(rows, uncut, beat),
                    });
                }
            }
        });

        it('carries a lane whose only row lies after the cut from the pass before', () => {
            const rows = [controller('expression', 2.75, 90, 11)];
            const trimmed = cutHead({ ...uncut, type: 'midi' }, 9.5, 1);

            expect(headMoves(rows, trimmed)).toEqual([{ controller: 11, value: 90 }]);
        });

        it('carries a lane row of the pass before the cut over that lane row from the pass before it', () => {
            const rows = [controller('press-this-pass', 0.2, 127), controller('lift-pass-before', 3.5, 0)];
            const trimmed = cutHead({ ...uncut, type: 'midi' }, 9.5, 1);

            expect(inForceAt(rows, uncut, 9.5)).toEqual({ '0:64': 127 });
            expect(headMoves(rows, trimmed)).toEqual([{ controller: 64, value: 127 }]);
        });

        it('posts the pass before ahead of this pass on the head, so one controller across channels ends on the later row', () => {
            // The instrument holds one value per controller number: the lift on
            // channel 1 played at 8.5 in the uncut loop, the press on channel 0
            // at 9.2, so the pedal is down at 9.5.
            const rows = [
                controller('press-this-pass', 0.2, 127, 64, 0),
                controller('lift-pass-before', 3.5, 0, 64, 1),
            ];
            const trimmed = cutHead({ ...uncut, type: 'midi' }, 9.5, 1);
            const onHead = projectClipControllerEvents({
                controlChanges: rows,
                clip: trimmed,
                fromBeat: trimmed.startBeat,
                toBeat: trimmed.endBeat,
            }).filter((move) => move.beat === trimmed.startBeat);

            expect(onHead.map(({ channel, value }) => ({ channel, value }))).toEqual([
                { channel: 1, value: 0 },
                { channel: 0, value: 127 },
            ]);
        });

        it('plays a row exactly on the cut once, never behind the value the pass before left', () => {
            const rows = [controller('press-on-cut', 0.5, 127), controller('lift', 3.5, 0)];
            const trimmed = cutHead({ ...uncut, type: 'midi' }, 9.5, 1);

            expect(headMoves(rows, trimmed)).toEqual([{ controller: 64, value: 127 }]);
        });

        it('carries nothing into a head cut less than a loop past its anchor, as the source played from the anchor', () => {
            // Timeline 2.5 lies in the first pass from the anchor at 1: no pass
            // ended before it, so the lift at 3.5 has not yet played there.
            const rows = [controller('lift', 3.5, 0)];
            const anchoredAtHead: Clip = { ...uncut, startBeat: 1, midiOffsetBeats: 0 };
            const trimmed = cutHead({ ...anchoredAtHead, type: 'midi' }, 2.5, 2.5);

            expect(inForceAt(rows, anchoredAtHead, 2.5)).toEqual({});
            expect(headMoves(rows, trimmed)).toEqual([]);
        });

        it('carries a non-dyadic loop into a head excised two passes and a fraction in', () => {
            // Loop [0.3, 2.5) anchored at 0.7: content 0.67 sits at timeline
            // 0.7 + 2 * 2.2 + 0.37 = 5.47, before the pass's first row at 0.9.
            const source: Clip = {
                startBeat: 0.7,
                endBeat: 13.9,
                midiOffsetBeats: 0.3,
                loopEnabled: true,
                loopLength: 2.2,
                loopOriginBeat: 0.7,
            };
            const rows = [
                controller('press', 0.9, 127),
                controller('expression', 1.6, 90, 11),
                controller('lift', 2.15, 0),
            ];
            const cutBeat = 0.7 + 2 * 2.2 + 0.37;
            const trimmed = cutHead({ ...source, type: 'midi' }, cutBeat, 1.9);
            const shiftBeats = cutBeat - 1.9;

            expect(inForceAt(rows, source, cutBeat)).toEqual({ '0:64': 0, '0:11': 90 });
            // In the order the pass before played them: expression at 1.6, the lift at 2.15.
            expect(headMoves(rows, trimmed)).toEqual([
                { controller: 11, value: 90 },
                { controller: 64, value: 0 },
            ]);
            for (const beat of [5.8, 6.33, 7.05, 9.41, 12.2]) {
                expect({ beat, held: inForceAt(rows, trimmed, beat - shiftBeats) }).toEqual({
                    beat,
                    held: inForceAt(rows, source, beat),
                });
            }
        });

        it('leaves a clip that does not loop, stale anchor and all, without a carry from past its head', () => {
            const clip: Clip = {
                startBeat: 9.5,
                endBeat: 13.3,
                midiOffsetBeats: 0.5,
                loopOriginBeat: 1,
                loopLength: 4,
            };

            expect(headMoves(pressThenLift, clip)).toEqual([]);
            expect(
                placed(
                    projectClipControllerEvents({ controlChanges: pressThenLift, clip, fromBeat: 9.5, toBeat: 13.3 })
                )
            ).toEqual([
                { beat: 10, value: 127 },
                { beat: 12.5, value: 0 },
            ]);
        });
    });
});

describe('projectClipControllerEvents — a head row sits on the clip start bit for bit', () => {
    type Clip = Parameters<typeof projectClipControllerEvents>[0]['clip'];

    const view = new DataView(new ArrayBuffer(8));
    /** The next float above `value`: one ulp, the unit a rebase rounding misses by. */
    function nextUp(value: number): number {
        view.setFloat64(0, value);
        view.setBigUint64(0, view.getBigUint64(0) + 1n);
        return view.getFloat64(0);
    }

    function beatsOf(clip: Clip, controlChanges: readonly MidiCC[]): number[] {
        return projectClipControllerEvents({
            controlChanges,
            clip,
            fromBeat: clip.startBeat,
            toBeat: clip.endBeat,
        }).map((event) => event.beat);
    }

    // `offset + (start - offset)` lands one ulp under 0.9 for offset 0.2, and one over 5.7 for offset 1.4.
    const headRows = [
        { name: 'under', start: 0.9, offset: 0.2 },
        { name: 'over', start: 5.7, offset: 1.4 },
    ];

    it.each(headRows)(
        'A1/A2 (main): a head row of a clip $name its start places exactly on it',
        ({ start, offset }) => {
            const clip: Clip = { startBeat: start, endBeat: start + 3, midiOffsetBeats: offset };

            expect(beatsOf(clip, [controller('head', offset, 127)])).toEqual([start]);
        }
    );

    it('places a row at its stored beat when the clip start equals its content offset', () => {
        const start = 0.03;
        const stored = 0.29;
        expect(start + (stored - start)).not.toBe(stored);
        const clip: Clip = { startBeat: start, endBeat: start + 3, midiOffsetBeats: start };

        expect(beatsOf(clip, [controller('mid', stored, 64)])).toEqual([stored]);
    });

    it('A3: a row carried onto the clip head lands exactly on the clip start', () => {
        const clip: Clip = { startBeat: 0.9, endBeat: 3.9, midiOffsetBeats: 0.2 };

        expect(beatsOf(clip, [controller('before', 0.05, 127)])).toEqual([0.9]);
    });

    it('A4: rows inside the window sit at the window start plus their distance from its head, within an ulp of the offset sum', () => {
        const clip: Clip = { startBeat: 0.9, endBeat: 3.9, midiOffsetBeats: 0.2 };

        const beats = beatsOf(clip, [controller('a', 0.5, 127), controller('b', 1.3, 0)]);

        expect(beats).toEqual([0.9 + (0.5 - 0.2), 0.9 + (1.3 - 0.2)]);
        for (const [index, content] of [0.5, 1.3].entries()) {
            const offsetSum = content + (0.9 - 0.2);
            expect(Math.abs(beats[index]! - offsetSum)).toBeLessThanOrEqual(nextUp(offsetSum) - offsetSum);
        }
    });

    it('places a head row of a later loop pass where a note at that content beat is placed', () => {
        const clip: Clip = { startBeat: 0.9, endBeat: 4.9, midiOffsetBeats: 0.2, loopEnabled: true, loopLength: 2 };
        const secondPassStart = clip.startBeat + 1 * 2;
        const projection = getGrooveProjection({ templates: [], assignments: [] });
        const [note] = projection.projectClipMidiEvents({
            events: [{ id: 'n', startBeat: 1.3, duration: 0.25, velocity: 100 }],
            clipId: 'clip-1',
            clipStartBeat: clip.startBeat,
            clipEndBeat: clip.endBeat,
            iterationStartBeat: secondPassStart,
            loopLengthBeats: 2,
            midiOffsetBeats: 0.2,
            loopEnabled: true,
        });

        const beats = beatsOf(clip, [controller('mid', 1.3, 64, 1)]);

        expect(beats).toContain(note!.startBeat);
        expect(beats).toEqual([0.9 + (1.3 - 0.2), note!.startBeat]);
    });

    it('plays a loop seam closing row nowhere and puts the next pass head on its own pass start', () => {
        const clip: Clip = { startBeat: 0.9, endBeat: 4.9, midiOffsetBeats: 0.2, loopEnabled: true, loopLength: 2 };

        const events = projectClipControllerEvents({
            controlChanges: [controller('down', 0.2, 127), controller('lift', 2.2, 0)],
            clip,
            fromBeat: clip.startBeat,
            toBeat: clip.endBeat,
        });

        expect(events.map((event) => [event.beat, event.value])).toEqual([
            [0.9, 127],
            [0.9 + 1 * 2, 127],
            [4.9, 0],
        ]);
    });

    it('puts the closing lift of a clip trimmed at both ends on the exact start of the clip that follows', () => {
        const trimmed: Clip = { startBeat: 0.9, endBeat: 3.7, midiOffsetBeats: 0.3 };
        const next: Clip = { startBeat: 3.7, endBeat: 6.7, midiOffsetBeats: 0.2 };

        const lift = projectClipControllerEvents({
            controlChanges: [controller('lift', 3.1, 0)],
            clip: trimmed,
            fromBeat: trimmed.startBeat,
            toBeat: trimmed.endBeat,
        });

        expect(lift.map((event) => [event.beat, event.value, event.closesClip])).toEqual([[3.7, 0, true]]);
        expect(beatsOf(next, [controller('press', 0.2, 127)])).toEqual([3.7]);
    });
    it('places a note and a controller at one content beat on bit-identical timeline beats in unanchored and anchored loops', () => {
        const projection = getGrooveProjection({ templates: [], assignments: [] });
        const noteBeatsOf = (clip: Clip, startBeat: number, duration = 0.25): number[] => {
            const loopLengthBeats = clip.loopLength ?? clip.endBeat - clip.startBeat;
            const { firstPassStartBeat, passCount } = resolveClipLoopPassGrid({
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
                loopOriginBeat: clip.loopOriginBeat,
                loopEnabled: clip.loopEnabled ?? false,
                loopLengthBeats,
                iterationCount: Math.ceil((clip.endBeat - clip.startBeat) / loopLengthBeats),
            });
            return Array.from({ length: passCount }, (_, pass) => pass).flatMap((pass) =>
                projection
                    .projectClipMidiEvents({
                        events: [{ id: 'n', startBeat, duration, velocity: 100 }],
                        clipId: 'clip-1',
                        clipStartBeat: clip.startBeat,
                        clipEndBeat: clip.endBeat,
                        iterationStartBeat: firstPassStartBeat + pass * loopLengthBeats,
                        loopLengthBeats,
                        midiOffsetBeats: clip.midiOffsetBeats ?? 0,
                        loopEnabled: clip.loopEnabled ?? false,
                        loopOriginBeat: clip.loopOriginBeat,
                    })
                    .map((event) => event.startBeat)
            );
        };

        const unanchored: Clip = { startBeat: 0.3, endBeat: 4.3, midiOffsetBeats: 0, loopEnabled: true, loopLength: 2 };
        const unanchoredExpected: ReadonlyArray<readonly [number, number[]]> = [
            [0.05, [0.35, 2.3499999999999996]],
            [0.1166875, [0.4166875, 2.4166874999999997]],
        ];
        for (const [contentBeat, expectedBeats] of unanchoredExpected) {
            const ccBeats = beatsOf(unanchored, [controller('cc', contentBeat, 64, 1)]);
            const noteBeats = noteBeatsOf(unanchored, contentBeat);
            expect(noteBeats).toEqual(expectedBeats);
            expect(ccBeats).toEqual(noteBeats);
        }

        const identityHead: Clip = {
            startBeat: 0.03,
            endBeat: 4.03,
            midiOffsetBeats: 0.03,
            loopEnabled: true,
            loopLength: 2,
        };
        expect(beatsOf(identityHead, [controller('cc', 0.29, 64, 1)])).toEqual([0.29, 2.29]);
        expect(noteBeatsOf(identityHead, 0.29)).toEqual([0.29, 2.29]);

        const anchoredEntry: Clip = {
            startBeat: 0.9,
            endBeat: 4.9,
            midiOffsetBeats: 0.1,
            loopEnabled: true,
            loopLength: 2,
            loopOriginBeat: 0.2,
        };
        expect(beatsOf(anchoredEntry, [controller('head', 0.1, 127)])).toEqual([0.9, 2.9]);
        expect(noteBeatsOf(anchoredEntry, 0.1)).toEqual([0.9, 2.9]);
        const anchoredEntryBeats = noteBeatsOf(anchoredEntry, 0.3);
        expect(anchoredEntryBeats).toEqual([1.1, 3.1]);
        expect(beatsOf(anchoredEntry, [controller('entry', 0.3, 64, 1)])).toEqual(anchoredEntryBeats);

        const anchoredWrapped: Clip = {
            startBeat: 0.9,
            endBeat: 4.9,
            midiOffsetBeats: 0.7,
            loopEnabled: true,
            loopLength: 2,
            loopOriginBeat: 0.2,
        };
        const anchoredWrappedExpected: ReadonlyArray<readonly [number, number[]]> = [
            [0.05, [2.25, 4.25]],
            [0.2, [2.4000000000000004, 4.4]],
            [0.3, [2.5, 4.5]],
        ];
        for (const [contentBeat, expectedBeats] of anchoredWrappedExpected) {
            const ccBeats = projectClipControllerEventsWithProvenance({
                controlChanges: [controller('wrap', contentBeat, 64, 1)],
                clip: anchoredWrapped,
                fromBeat: anchoredWrapped.startBeat,
                toBeat: anchoredWrapped.endBeat,
            })
                .filter((event) => event.origin === 'source')
                .map((event) => event.beat);
            const noteBeats = noteBeatsOf(anchoredWrapped, contentBeat);
            expect(noteBeats).toEqual(expectedBeats);
            expect(ccBeats).toEqual(noteBeats);
        }
    });

    it('treats sub-noise loop-modulo remainder from decimal clip starts as exact seam alignment', () => {
        const projection = getGrooveProjection({ templates: [], assignments: [] });
        const noteBeatsOf = (clip: Clip, startBeat: number, duration = 0.1): number[] => {
            const loopLengthBeats = clip.loopLength ?? clip.endBeat - clip.startBeat;
            const { firstPassStartBeat, passCount } = resolveClipLoopPassGrid({
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
                loopOriginBeat: clip.loopOriginBeat,
                loopEnabled: clip.loopEnabled ?? false,
                loopLengthBeats,
                iterationCount: Math.ceil((clip.endBeat - clip.startBeat) / loopLengthBeats),
            });
            return Array.from({ length: passCount }, (_, pass) => pass).flatMap((pass) =>
                projection
                    .projectClipMidiEvents({
                        events: [{ id: 'n', startBeat, duration, velocity: 100 }],
                        clipId: 'clip-1',
                        clipStartBeat: clip.startBeat,
                        clipEndBeat: clip.endBeat,
                        iterationStartBeat: firstPassStartBeat + pass * loopLengthBeats,
                        loopLengthBeats,
                        midiOffsetBeats: clip.midiOffsetBeats ?? 0,
                        loopEnabled: clip.loopEnabled ?? false,
                        loopOriginBeat: clip.loopOriginBeat,
                    })
                    .map((event) => event.startBeat)
            );
        };

        // Case 1a: 0 < remainderBeats <= 1e-12 — closing pedal lift on the final seam is not dropped.
        const closingSeamClip: Clip = {
            startBeat: 0.9,
            endBeat: 1.5,
            midiOffsetBeats: 1.1102230246251565e-16,
            loopEnabled: true,
            loopLength: 0.3,
            loopOriginBeat: 0.3,
        };
        const closingLift = projectClipControllerEvents({
            controlChanges: [controller('lift', -0.3, 0, 64)],
            clip: closingSeamClip,
            fromBeat: closingSeamClip.startBeat,
            toBeat: closingSeamClip.endBeat,
        });
        expect(
            closingLift.map((event) => ({ beat: event.beat, value: event.value, closesClip: event.closesClip }))
        ).toEqual([{ beat: 1.5, value: 0, closesClip: true }]);

        // Case 1b: leftward trim with sub-noise remainder below loopLengthBeats — no spurious carry and exact note parity.
        const leftwardSeamClip: Clip = {
            startBeat: 0.3,
            endBeat: 0.9,
            midiOffsetBeats: 0,
            loopEnabled: true,
            loopLength: 0.3,
            loopOriginBeat: 0.9,
        };
        const leftwardEvents = projectClipControllerEventsWithProvenance({
            controlChanges: [controller('mid', 0.7, 64, 1)],
            clip: leftwardSeamClip,
            fromBeat: leftwardSeamClip.startBeat,
            toBeat: leftwardSeamClip.endBeat,
        });
        expect(leftwardEvents.map((event) => [event.origin, event.beat])).toEqual([
            ['source', 0.39999999999999986],
            ['source', 0.6999999999999998],
        ]);
        expect(noteBeatsOf(leftwardSeamClip, 0.7)).toEqual([0.39999999999999986, 0.6999999999999998]);
        expect(beatsOf(leftwardSeamClip, [controller('at-entry', 0.6, 64, 1)])).toEqual([0.3, 0.6]);
        expect(noteBeatsOf(leftwardSeamClip, 0.6)).toEqual([0.3, 0.6]);

        // Case 2: loopLengthBeats - remainderBeats <= 1e-12 — no spurious pass-1 carry and exact note/CC parity.
        const upperSeamClip: Clip = {
            startBeat: 1.3,
            endBeat: 2.1,
            midiOffsetBeats: 0.19999999999999996,
            loopEnabled: true,
            loopLength: 0.4,
            loopOriginBeat: 0.1,
        };
        for (const [contentBeat, expectedEvents, expectedNoteBeats] of [
            [
                -1,
                [
                    ['source', 1.3],
                    ['source', 1.7000000000000002],
                ],
                [1.3, 1.7000000000000002],
            ],
            [
                -0.85,
                [
                    ['carried', 1.3],
                    ['source', 1.4500000000000002],
                    ['source', 1.85],
                ],
                [1.4500000000000002, 1.85],
            ],
        ] as const) {
            const events = projectClipControllerEventsWithProvenance({
                controlChanges: [controller('cc', contentBeat, 64, 1)],
                clip: upperSeamClip,
                fromBeat: upperSeamClip.startBeat,
                toBeat: upperSeamClip.endBeat,
            });
            expect(events.map((event) => [event.origin, event.beat])).toEqual([...expectedEvents]);
            expect(noteBeatsOf(upperSeamClip, contentBeat)).toEqual([...expectedNoteBeats]);
        }
    });

    it('keeps head, entry, and wrapped note/controller placement identical for sub-tolerance trims in (1e-12, 1e-9]', () => {
        const projection = getGrooveProjection({ templates: [], assignments: [] });
        const noteBeatsOf = (clip: Clip, startBeat: number, duration = 0.25): number[] => {
            const loopLengthBeats = clip.loopLength ?? clip.endBeat - clip.startBeat;
            const { firstPassStartBeat, passCount } = resolveClipLoopPassGrid({
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
                loopOriginBeat: clip.loopOriginBeat,
                loopEnabled: clip.loopEnabled ?? false,
                loopLengthBeats,
                iterationCount: Math.ceil((clip.endBeat - clip.startBeat) / loopLengthBeats),
            });
            return Array.from({ length: passCount }, (_, pass) => pass).flatMap((pass) =>
                projection
                    .projectClipMidiEvents({
                        events: [{ id: 'n', startBeat, duration, velocity: 100 }],
                        clipId: 'clip-1',
                        clipStartBeat: clip.startBeat,
                        clipEndBeat: clip.endBeat,
                        iterationStartBeat: firstPassStartBeat + pass * loopLengthBeats,
                        loopLengthBeats,
                        midiOffsetBeats: clip.midiOffsetBeats ?? 0,
                        loopEnabled: clip.loopEnabled ?? false,
                        loopOriginBeat: clip.loopOriginBeat,
                    })
                    .map((event) => event.startBeat)
            );
        };
        const sourceCcBeatsOf = (clip: Clip, beat: number): number[] =>
            projectClipControllerEventsWithProvenance({
                controlChanges: [controller('cc', beat, 64, 1)],
                clip,
                fromBeat: clip.startBeat,
                toBeat: clip.endBeat,
            })
                .filter((event) => event.origin === 'source')
                .map((event) => event.beat);

        const negativeTrimStart = 2 - 1e-10;
        const negativeTrimClip: Clip = {
            startBeat: negativeTrimStart,
            endBeat: negativeTrimStart + 4,
            loopOriginBeat: 0,
            midiOffsetBeats: negativeTrimStart + 2,
            loopEnabled: true,
            loopLength: 2,
        };
        expect(beatsOf(negativeTrimClip, [controller('head', negativeTrimClip.midiOffsetBeats!, 64, 1)])).toEqual([
            1.9999999999, 3.9999999999,
        ]);
        expect(noteBeatsOf(negativeTrimClip, negativeTrimClip.midiOffsetBeats!, 0.02)).toEqual([
            1.9999999999, 3.9999999999,
        ]);
        for (const [contentBeat, expectedBeats] of [
            [2.05, [2.05, 4.05]],
            [2.5, [2.5, 4.5]],
        ] as const) {
            const ccBeats = sourceCcBeatsOf(negativeTrimClip, contentBeat);
            const noteBeats = noteBeatsOf(negativeTrimClip, contentBeat);
            expect(ccBeats).toEqual([...expectedBeats]);
            expect(noteBeats).toEqual([...expectedBeats]);
            expect(ccBeats).toEqual(noteBeats);
        }

        const positiveTrimStart = 2 + 1e-10;
        const positiveTrimClip: Clip = {
            startBeat: positiveTrimStart,
            endBeat: positiveTrimStart + 4,
            loopOriginBeat: 0,
            midiOffsetBeats: positiveTrimStart + 2,
            loopEnabled: true,
            loopLength: 2,
        };
        for (const [contentBeat, expectedBeats] of [
            [2.05, [2.05, 4.05]],
            [2.5, [2.5, 4.5]],
        ] as const) {
            const ccBeats = sourceCcBeatsOf(positiveTrimClip, contentBeat);
            const noteBeats = noteBeatsOf(positiveTrimClip, contentBeat);
            expect(ccBeats).toEqual([...expectedBeats]);
            expect(noteBeats).toEqual([...expectedBeats]);
            expect(ccBeats).toEqual(noteBeats);
        }
        const wrappedZeroCcBeats = projectClipControllerEvents({
            controlChanges: [controller('head', positiveTrimStart, 127, 1), controller('wrap', 2, 64, 1)],
            clip: positiveTrimClip,
            fromBeat: positiveTrimClip.startBeat,
            toBeat: positiveTrimClip.endBeat,
        })
            .filter((event) => event.id === 'wrap')
            .map((event) => event.beat);
        const wrappedZeroNoteBeats = noteBeatsOf(positiveTrimClip, 2, 0);
        expect(wrappedZeroCcBeats).toEqual([4, 6]);
        expect(wrappedZeroNoteBeats).toEqual([4, 6]);
        expect(wrappedZeroCcBeats).toEqual(wrappedZeroNoteBeats);

        const positiveInteriorBeat = 2 + 5e-11;
        const positiveInteriorNoteBeats = noteBeatsOf(positiveTrimClip, positiveInteriorBeat, 1e-11);
        const positiveInteriorCcEvents = projectClipControllerEvents({
            controlChanges: [controller('interior', positiveInteriorBeat, 64, 1)],
            clip: positiveTrimClip,
            fromBeat: positiveTrimClip.startBeat,
            toBeat: positiveTrimClip.endBeat,
        });
        const positiveInteriorWrappedCcBeats = positiveInteriorCcEvents
            .filter(
                (event) => event.beat !== positiveTrimClip.startBeat && event.beat !== positiveTrimClip.startBeat + 2
            )
            .map((event) => event.beat);
        expect(positiveInteriorNoteBeats).toEqual([4.00000000005, 6.00000000005]);
        expect(positiveInteriorWrappedCcBeats).toEqual([4.00000000005, 6.00000000005]);
        expect(positiveInteriorWrappedCcBeats).toEqual(positiveInteriorNoteBeats);

        const negativeZeroOffsetClip: Clip = {
            startBeat: 2 - 1e-10,
            endBeat: 6 - 1e-10,
            loopOriginBeat: 0,
            midiOffsetBeats: 0,
            loopEnabled: true,
            loopLength: 2,
        };
        const negativeInteriorBeat = 5e-11;
        const negativeInteriorNoteBeats = noteBeatsOf(negativeZeroOffsetClip, negativeInteriorBeat, 1e-11);
        const negativeInteriorCcBeats = beatsOf(negativeZeroOffsetClip, [
            controller('interior', negativeInteriorBeat, 64, 1),
        ]);
        expect(negativeInteriorNoteBeats).toEqual([1.99999999995, 3.99999999995]);
        expect(negativeInteriorCcBeats).toEqual([1.99999999995, 3.99999999995]);
        expect(negativeInteriorCcBeats).toEqual(negativeInteriorNoteBeats);

        expect(sourceCcBeatsOf(negativeTrimClip, 3.9999999995)).toEqual([1.9999999999, 3.9999999999]);
        expect(noteBeatsOf(negativeTrimClip, 3.9999999995)).toEqual([1.9999999999, 3.9999999999]);
        expect(sourceCcBeatsOf(positiveTrimClip, 2 + 1e-10 - 5e-13)).toEqual([2.0000000001, 4.0000000001]);
        expect(noteBeatsOf(positiveTrimClip, 2 + 1e-10 - 5e-13)).toEqual([2.0000000001, 4.0000000001]);

        const anchoredSeamClip: Clip = {
            startBeat: 0,
            endBeat: 4,
            loopOriginBeat: 0,
            loopLength: 2,
            midiOffsetBeats: 0,
            loopEnabled: true,
        };
        const unanchoredSeamClip: Clip = {
            startBeat: 0,
            endBeat: 4,
            loopLength: 2,
            midiOffsetBeats: 0,
            loopEnabled: true,
        };
        expect(noteBeatsOf(anchoredSeamClip, 1.9999999995)).toEqual([]);
        expect(beatsOf(anchoredSeamClip, [controller('c', 1.9999999995, 64, 1)])).toEqual([]);
        expect(noteBeatsOf(unanchoredSeamClip, 1.9999999995)).toEqual([]);
        expect(beatsOf(unanchoredSeamClip, [controller('c', 1.9999999995, 64, 1)])).toEqual([]);
        expect(noteBeatsOf(positiveTrimClip, 4 - 5e-10)).toEqual([]);
        expect(sourceCcBeatsOf(positiveTrimClip, 4 - 5e-10)).toEqual([]);
    });

    it('drops sub-noise trailing wrapped segments at anchored loop clip ends without missing the closing lift', () => {
        const projection = getGrooveProjection({ templates: [], assignments: [] });
        const noteBeatsOf = (clip: Clip, startBeat: number, duration = 0.1): number[] => {
            const loopLengthBeats = clip.loopLength ?? clip.endBeat - clip.startBeat;
            const { firstPassStartBeat, passCount } = resolveClipLoopPassGrid({
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
                loopOriginBeat: clip.loopOriginBeat,
                loopEnabled: clip.loopEnabled ?? false,
                loopLengthBeats,
                iterationCount: Math.ceil((clip.endBeat - clip.startBeat) / loopLengthBeats),
            });
            return Array.from({ length: passCount }, (_, pass) => pass).flatMap((pass) =>
                projection
                    .projectClipMidiEvents({
                        events: [{ id: 'n', startBeat, duration, velocity: 100 }],
                        clipId: 'clip-1',
                        clipStartBeat: clip.startBeat,
                        clipEndBeat: clip.endBeat,
                        iterationStartBeat: firstPassStartBeat + pass * loopLengthBeats,
                        loopLengthBeats,
                        midiOffsetBeats: clip.midiOffsetBeats ?? 0,
                        loopEnabled: clip.loopEnabled ?? false,
                        loopOriginBeat: clip.loopOriginBeat,
                    })
                    .map((event) => event.startBeat)
            );
        };

        const decimalClip: Clip = {
            startBeat: 0.35,
            endBeat: 1.4,
            loopOriginBeat: 0.7,
            loopLength: 0.7,
            midiOffsetBeats: 0,
            loopEnabled: true,
        };
        const decimalLift = projectClipControllerEvents({
            controlChanges: [controller('lift', 1.05, 0, 64)],
            clip: decimalClip,
            fromBeat: decimalClip.startBeat,
            toBeat: decimalClip.endBeat,
        });
        expect(decimalLift.map(({ beat, value, closesClip }) => ({ beat, value, closesClip }))).toEqual([
            { beat: 1.4, value: 0, closesClip: true },
        ]);
        const decimalWrappedCcs = projectClipControllerEventsWithProvenance({
            controlChanges: [controller('cc', 0.35, 64, 1)],
            clip: decimalClip,
            fromBeat: decimalClip.startBeat,
            toBeat: decimalClip.endBeat,
        });
        expect(decimalWrappedCcs.some((event) => Math.abs(event.beat - 1.4) < 1e-9)).toBe(false);
        expect(decimalWrappedCcs.filter((event) => event.origin === 'source').map((event) => event.beat)).toEqual([
            0.7,
        ]);
        expect(noteBeatsOf(decimalClip, 0.35)).toEqual([0.7]);

        const thirdClip: Clip = {
            startBeat: 0.1,
            endBeat: 1,
            loopOriginBeat: 1 / 3,
            loopLength: 1 / 3,
            midiOffsetBeats: 0,
            loopEnabled: true,
        };
        const closingLiftBeat = 2 / 3 - 0.1;
        const thirdLift = projectClipControllerEvents({
            controlChanges: [controller('lift', closingLiftBeat, 0, 64)],
            clip: thirdClip,
            fromBeat: thirdClip.startBeat,
            toBeat: thirdClip.endBeat,
        });
        expect(thirdLift.map(({ beat, value, closesClip }) => ({ beat, value, closesClip }))).toEqual([
            { beat: 1, value: 0, closesClip: true },
        ]);
        const regionStartBeat = 1 / 3 - 0.1;
        const thirdWrappedCcs = projectClipControllerEventsWithProvenance({
            controlChanges: [controller('cc', regionStartBeat, 64, 1)],
            clip: thirdClip,
            fromBeat: thirdClip.startBeat,
            toBeat: thirdClip.endBeat,
        });
        expect(thirdWrappedCcs.some((event) => Math.abs(event.beat - 1) < 1e-9)).toBe(false);
        expect(thirdWrappedCcs.filter((event) => event.origin === 'source').map((event) => event.beat)).toEqual([
            1 / 3,
            2 / 3,
        ]);
        expect(noteBeatsOf(thirdClip, regionStartBeat)).toEqual([1 / 3, 2 / 3]);
    });

    it('places 1-ULP sub-entryOverflow notes and carried controllers on exact entry beats bit-for-bit', () => {
        const projection = getGrooveProjection({ templates: [], assignments: [] });
        const noteBeatsOf = (clip: Clip, startBeat: number, duration = 0.05): number[] => {
            const loopLengthBeats = clip.loopLength ?? clip.endBeat - clip.startBeat;
            const { firstPassStartBeat, passCount } = resolveClipLoopPassGrid({
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
                loopOriginBeat: clip.loopOriginBeat,
                loopEnabled: clip.loopEnabled ?? false,
                loopLengthBeats,
                iterationCount: Math.ceil((clip.endBeat - clip.startBeat) / loopLengthBeats),
            });
            return Array.from({ length: passCount }, (_, pass) => pass).flatMap((pass) =>
                projection
                    .projectClipMidiEvents({
                        events: [{ id: 'n', startBeat, duration, velocity: 100 }],
                        clipId: 'clip-1',
                        clipStartBeat: clip.startBeat,
                        clipEndBeat: clip.endBeat,
                        iterationStartBeat: firstPassStartBeat + pass * loopLengthBeats,
                        loopLengthBeats,
                        midiOffsetBeats: clip.midiOffsetBeats ?? 0,
                        loopEnabled: clip.loopEnabled ?? false,
                        loopOriginBeat: clip.loopOriginBeat,
                    })
                    .map((event) => event.startBeat)
            );
        };

        const clipA: Clip = {
            startBeat: 0.1,
            endBeat: 1.0,
            loopOriginBeat: 0.3,
            loopLength: 0.3,
            midiOffsetBeats: 0.7,
            loopEnabled: true,
        };
        const contentBeatA = 0.7 - (0.1 - 0.3) + positiveLoopModulo(0.1 - 0.3, 0.3);
        expect(contentBeatA).toBe(0.9999999999999999);
        expect(contentBeatA).toBeLessThan(1.0);
        expect(beatsOf(clipA, [controller('cc', contentBeatA, 64, 1)])).toEqual([0.1, 0.4, 0.7]);
        expect(noteBeatsOf(clipA, contentBeatA)).toEqual([0.1, 0.4, 0.7]);

        const clipB: Clip = {
            startBeat: 0.9,
            endBeat: 1.95,
            loopOriginBeat: 1.2,
            loopLength: 0.35,
            midiOffsetBeats: 0,
            loopEnabled: true,
        };
        const contentBeatB = 0 - (0.9 - 1.2) + 0.05;
        expect(contentBeatB).toBe(0.3499999999999999);
        expect(contentBeatB).toBeLessThan(0.35);
        expect(beatsOf(clipB, [controller('cc', contentBeatB, 64, 1)])).toEqual([0.9, 1.25, 1.6]);
        expect(noteBeatsOf(clipB, contentBeatB)).toEqual([0.9, 1.25, 1.6]);
    });

    it('keeps (4e-11, 1e-9] trailing loop passes identically across notes and controllers on unanchored and headOnSeam clips', () => {
        const projection = getGrooveProjection({ templates: [], assignments: [] });
        const noteBeatsOf = (clip: Clip, startBeat: number, duration: number): number[] => {
            const loopLengthBeats = clip.loopLength ?? clip.endBeat - clip.startBeat;
            const { firstPassStartBeat, passCount } = resolveClipLoopPassGrid({
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
                loopOriginBeat: clip.loopOriginBeat,
                loopEnabled: clip.loopEnabled ?? false,
                loopLengthBeats,
                iterationCount: Math.ceil((clip.endBeat - clip.startBeat) / loopLengthBeats),
            });
            return Array.from({ length: passCount }, (_, pass) => pass).flatMap((pass) =>
                projection
                    .projectClipMidiEvents({
                        events: [{ id: 'n', startBeat, duration, velocity: 100 }],
                        clipId: 'clip-1',
                        clipStartBeat: clip.startBeat,
                        clipEndBeat: clip.endBeat,
                        iterationStartBeat: firstPassStartBeat + pass * loopLengthBeats,
                        loopLengthBeats,
                        midiOffsetBeats: clip.midiOffsetBeats ?? 0,
                        loopEnabled: clip.loopEnabled ?? false,
                        loopOriginBeat: clip.loopOriginBeat,
                    })
                    .map((event) => event.startBeat)
            );
        };

        const unanchoredClip: Clip = {
            startBeat: 0,
            endBeat: 2 + 5e-10,
            midiOffsetBeats: 0,
            loopEnabled: true,
            loopLength: 2,
        };
        expect(beatsOf(unanchoredClip, [controller('cc', 0, 64, 1)])).toEqual([0, 2]);
        expect(noteBeatsOf(unanchoredClip, 0, 0.1)).toEqual([0, 2]);

        const headOnSeamClip: Clip = {
            startBeat: 2 - 1e-10,
            endBeat: 4 - 5e-11,
            loopOriginBeat: 0,
            midiOffsetBeats: 4 - 1e-10,
            loopEnabled: true,
            loopLength: 2,
        };
        expect(beatsOf(headOnSeamClip, [controller('cc', 4 - 1e-10, 64, 1)])).toEqual([2 - 1e-10, 4 - 1e-10]);
        expect(noteBeatsOf(headOnSeamClip, 4 - 1e-10, 0.02)).toEqual([2 - 1e-10, 4 - 1e-10]);
    });

    it('carries a controller row inside a deep -1e-10 headOnSeam entry window onto the clip start and plays it visible', () => {
        const clip: Clip = {
            startBeat: 4 - 1e-10,
            endBeat: 6 - 1e-10,
            loopOriginBeat: 0,
            midiOffsetBeats: 0,
            loopEnabled: true,
            loopLength: 2,
        };
        expect(beatsOf(clip, [controller('cc-entry', -2 + 5e-11, 64, 1)])).toEqual([4 - 1e-10, 4 - 1e-10 + 5e-11]);
    });
});

describe('projectClipControllerEvents on a triplet loop far along the timeline', () => {
    it('places one move per whole loop and none for a rounding pass', () => {
        const mismatches: Array<{ startSteps: number; loopSteps: number; loops: number; placedMoves: number }> = [];
        for (let startSteps = 0; startSteps < 6; startSteps++) {
            for (let loopSteps = 1; loopSteps <= 4; loopSteps++) {
                for (let loops = 2; loops <= 12; loops++) {
                    const startBeat = 10_000 + startSteps / 3;
                    const endBeat = 10_000 + (startSteps + loops * loopSteps) / 3;
                    const moves = projectClipControllerEvents({
                        controlChanges: [controller('a', 0, 64, 1)],
                        clip: { startBeat, endBeat, loopEnabled: true, loopLength: loopSteps / 3 },
                        fromBeat: startBeat,
                        toBeat: endBeat,
                    });
                    if (moves.length !== loops) {
                        mismatches.push({ startSteps, loopSteps, loops, placedMoves: moves.length });
                    }
                }
            }
        }
        expect(mismatches).toEqual([]);
    });
});

describe('projectClipControllerEvents closing line of a triplet loop far along the timeline', () => {
    it('plays a pedal lift stored on the closing line once, on the clip end, and at no inner seam', () => {
        const clip = {
            startBeat: 10_000 + 2 * (1 / 3),
            endBeat: 10_000 + 4 * (1 / 3),
            loopEnabled: true,
            loopLength: 1 / 3,
        };

        const events = projectClipControllerEvents({
            controlChanges: [controller('press', 1 / 6, 127), controller('lift', 1 / 3, 0)],
            clip,
            fromBeat: clip.startBeat,
            toBeat: clip.endBeat,
        });

        const lifts = events.filter((event) => event.value === 0);
        expect(lifts.map(({ beat, closesClip }) => ({ beat, closesClip }))).toEqual([
            { beat: clip.endBeat, closesClip: true },
        ]);
    });
});
