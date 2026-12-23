import { describe, expect, it } from 'vitest';

import { projectChannelBend } from '#/modules/MIDI/useCases';

import { projectNoteExpressionCurves } from '../projectNoteExpressionCurves';

/** 120 BPM at 48 kHz: one beat is half a second, 24000 frames. */
const FRAMES_PER_BEAT = 24_000;

function frameAtBeat(beat: number): number {
    return Math.round(beat * FRAMES_PER_BEAT);
}

describe('projectNoteExpressionCurves', () => {
    it('posts one change per curve point, each with the full expression in force', () => {
        const { atStart, changes } = projectNoteExpressionCurves({
            note: {
                pressure: 10,
                slide: 64,
                pitchBend: 2048,
                pitchBendRangeSemitones: 12,
                expression: {
                    pressure: [
                        { offsetBeats: 0.5, value: 40 },
                        { offsetBeats: 1, value: 90 },
                        { offsetBeats: 1.5, value: 20 },
                    ],
                },
            },
            startBeat: 2,
            releaseFrame: frameAtBeat(4),
            frameAtBeat,
        });

        expect(atStart).toBeUndefined();
        expect(changes).toEqual([
            {
                beat: 2.5,
                frame: frameAtBeat(2.5),
                expression: { pressure: 40, slide: 64, pitchBend: 2048, pitchBendRangeSemitones: 12 },
            },
            {
                beat: 3,
                frame: frameAtBeat(3),
                expression: { pressure: 90, slide: 64, pitchBend: 2048, pitchBendRangeSemitones: 12 },
            },
            {
                beat: 3.5,
                frame: frameAtBeat(3.5),
                expression: { pressure: 20, slide: 64, pitchBend: 2048, pitchBendRangeSemitones: 12 },
            },
        ]);
    });

    it('posts one change per distinct offset when curves of different dimensions interleave', () => {
        const { changes } = projectNoteExpressionCurves({
            note: {
                pressure: 10,
                slide: 64,
                pitchBendRangeSemitones: 2,
                expression: {
                    pressure: [
                        { offsetBeats: 0.5, value: 40 },
                        { offsetBeats: 1, value: 90 },
                    ],
                    pitchBend: [
                        { offsetBeats: 0.25, value: 1000 },
                        { offsetBeats: 1, value: -500 },
                    ],
                },
            },
            startBeat: 0,
            releaseFrame: frameAtBeat(2),
            frameAtBeat,
        });

        expect(changes.map((change) => change.beat)).toEqual([0.25, 0.5, 1]);
        expect(changes.map((change) => change.expression)).toEqual([
            { pressure: 10, slide: 64, pitchBend: 1000, pitchBendRangeSemitones: 2 },
            { pressure: 40, slide: 64, pitchBend: 1000, pitchBendRangeSemitones: 2 },
            { pressure: 90, slide: 64, pitchBend: -500, pitchBendRangeSemitones: 2 },
        ]);
    });

    it('drops every point at or past the release frame of a note a loop cut shortened', () => {
        const { changes } = projectNoteExpressionCurves({
            note: {
                pressure: 10,
                expression: {
                    pressure: [
                        { offsetBeats: 0.5, value: 40 },
                        { offsetBeats: 1, value: 90 },
                        { offsetBeats: 1.5, value: 20 },
                    ],
                },
            },
            startBeat: 0,
            // The note was two beats long; the loop end cut it to one.
            releaseFrame: frameAtBeat(1),
            frameAtBeat,
        });

        expect(changes.map((change) => change.expression.pressure)).toEqual([40]);
    });

    it('moves the points with the start the caller plays the note at', () => {
        const note = { pressure: 10, expression: { pressure: [{ offsetBeats: 1, value: 90 }] } };

        const onTime = projectNoteExpressionCurves({ note, startBeat: 2, releaseFrame: frameAtBeat(4), frameAtBeat });
        const grooved = projectNoteExpressionCurves({
            note,
            startBeat: 2.1,
            releaseFrame: frameAtBeat(4.1),
            frameAtBeat,
        });

        expect(onTime.changes.map((change) => change.frame)).toEqual([frameAtBeat(3)]);
        expect(grooved.changes.map((change) => change.frame)).toEqual([frameAtBeat(3.1)]);
    });

    it('folds a point on the start frame into the start expression instead of posting a second event', () => {
        const { atStart, changes } = projectNoteExpressionCurves({
            note: {
                pressure: 10,
                expression: {
                    pressure: [
                        // Closer to the start than one frame.
                        { offsetBeats: 1e-6, value: 70 },
                        { offsetBeats: 1, value: 90 },
                    ],
                },
            },
            startBeat: 0,
            releaseFrame: frameAtBeat(2),
            frameAtBeat,
        });

        expect(atStart).toEqual({ pressure: 70 });
        expect(changes.map((change) => change.frame)).toEqual([frameAtBeat(1)]);
    });

    it('collapses points that share a frame to the last of them', () => {
        const { changes } = projectNoteExpressionCurves({
            note: {
                expression: {
                    pressure: [
                        { offsetBeats: 1, value: 30 },
                        { offsetBeats: 1 + 1e-6, value: 50 },
                    ],
                },
            },
            startBeat: 0,
            releaseFrame: frameAtBeat(2),
            frameAtBeat,
        });

        expect(changes).toHaveLength(1);
        expect(changes[0]?.expression.pressure).toBe(50);
    });

    it('clamps each dimension and defaults the bend range only when there is a bend', () => {
        const { changes } = projectNoteExpressionCurves({
            note: {
                expression: {
                    pressure: [{ offsetBeats: 0.5, value: 200 }],
                    pitchBend: [{ offsetBeats: 1, value: 9000 }],
                },
            },
            startBeat: 0,
            releaseFrame: frameAtBeat(2),
            frameAtBeat,
        });

        expect(changes.map((change) => change.expression)).toEqual([
            { pressure: 127, slide: undefined, pitchBend: undefined },
            { pressure: 127, slide: undefined, pitchBend: 8191, pitchBendRangeSemitones: 48 },
        ]);
    });

    it('clamps slide above its range and every dimension below its range', () => {
        const { changes } = projectNoteExpressionCurves({
            note: {
                expression: {
                    pressure: [{ offsetBeats: 0.5, value: -10 }],
                    slide: [{ offsetBeats: 1, value: 300 }],
                    pitchBend: [{ offsetBeats: 1.5, value: -9000 }],
                },
            },
            startBeat: 0,
            releaseFrame: frameAtBeat(2),
            frameAtBeat,
        });

        // Slide holds 300 at the second point, then is read again, still clamped, at the third.
        expect(changes.map((change) => change.expression)).toEqual([
            { pressure: 0, slide: undefined, pitchBend: undefined },
            { pressure: 0, slide: 127, pitchBend: undefined },
            { pressure: 0, slide: 127, pitchBend: -8192, pitchBendRangeSemitones: 48 },
        ]);
    });

    it('clamps slide below its range to 0', () => {
        const { changes } = projectNoteExpressionCurves({
            note: { expression: { slide: [{ offsetBeats: 0.5, value: -10 }] } },
            startBeat: 0,
            releaseFrame: frameAtBeat(2),
            frameAtBeat,
        });

        expect(changes.map((change) => change.expression.slide)).toEqual([0]);
    });

    it('measures offsets from the uncut note start, folding the points a cut passed into the start', () => {
        // The note began at beat 1 but plays from beat 2, one beat in.
        const { atStart, changes } = projectNoteExpressionCurves({
            note: {
                pressure: 10,
                expression: {
                    pressure: [
                        { offsetBeats: 0.5, value: 40 },
                        { offsetBeats: 2, value: 20 },
                    ],
                },
            },
            startBeat: 2,
            beatsIntoNote: 1,
            releaseFrame: frameAtBeat(5),
            frameAtBeat,
        });

        expect(atStart).toEqual({ pressure: 40, slide: undefined, pitchBend: undefined });
        expect(changes).toEqual([
            {
                beat: 3,
                frame: frameAtBeat(3),
                expression: { pressure: 20, slide: undefined, pitchBend: undefined },
            },
        ]);
    });

    it('starts the note on the last point a cut passed, not the first', () => {
        // The note began at beat 0 and plays from beat 2: three points lie behind the cut, one ahead of it.
        const { atStart, changes } = projectNoteExpressionCurves({
            note: {
                pressure: 10,
                expression: {
                    pressure: [
                        { offsetBeats: 0.5, value: 40 },
                        { offsetBeats: 1, value: 60 },
                        { offsetBeats: 1.5, value: 90 },
                        { offsetBeats: 3, value: 20 },
                    ],
                },
            },
            startBeat: 2,
            beatsIntoNote: 2,
            releaseFrame: frameAtBeat(4),
            frameAtBeat,
        });

        expect(atStart?.pressure).toBe(90);
        expect(changes.map((change) => [change.beat, change.expression.pressure])).toEqual([[3, 20]]);
    });

    it('starts the note on its last point when a cut passed every point of it', () => {
        const { atStart, changes } = projectNoteExpressionCurves({
            note: {
                pressure: 10,
                expression: {
                    pressure: [
                        { offsetBeats: 0.5, value: 40 },
                        { offsetBeats: 1, value: 60 },
                    ],
                },
            },
            startBeat: 2,
            beatsIntoNote: 2,
            releaseFrame: frameAtBeat(4),
            frameAtBeat,
        });

        expect(atStart?.pressure).toBe(60);
        expect(changes).toEqual([]);
    });

    it('clamps a recorded bend range above 127 to 127', () => {
        const { changes } = projectNoteExpressionCurves({
            note: {
                pitchBendRangeSemitones: 500,
                expression: { pitchBend: [{ offsetBeats: 0.5, value: 100 }] },
            },
            startBeat: 0,
            releaseFrame: frameAtBeat(2),
            frameAtBeat,
        });

        expect(changes[0]?.expression.pitchBendRangeSemitones).toBe(127);
    });

    it('clamps a recorded bend range below 0 to 0', () => {
        const { changes } = projectNoteExpressionCurves({
            note: {
                pitchBendRangeSemitones: -3,
                expression: { pitchBend: [{ offsetBeats: 0.5, value: 100 }] },
            },
            startBeat: 0,
            releaseFrame: frameAtBeat(2),
            frameAtBeat,
        });

        expect(changes[0]?.expression.pitchBendRangeSemitones).toBe(0);
    });

    it('projects nothing for a note without recorded curves', () => {
        expect(
            projectNoteExpressionCurves({
                note: { pressure: 10, slide: 64, pitchBend: 100 },
                startBeat: 0,
                releaseFrame: frameAtBeat(2),
                frameAtBeat,
            })
        ).toEqual({ changes: [] });
    });

    describe('with the track channel pitch bend', () => {
        const move = (beat: number, value: number, rangeSemitones = 2, channel = 0, channelScoped = false) => ({
            beat,
            frame: frameAtBeat(beat),
            recordedBeat: beat,
            value,
            rangeSemitones,
            channel,
            channelScoped,
        });
        /** A move a pass head plays at `beat`, carried from the row recorded at `recordedBeat` before it. */
        const carried = (beat: number, recordedBeat: number, value: number) => ({
            ...move(beat, value),
            recordedBeat,
        });
        const plainNote = { pressure: 10, slide: 64 };

        describe('per MIDI channel', () => {
            const channelTwoNote = { pressure: 10, slide: 64, channel: 2 };

            it('moves a sounding note only by the recorded moves of its own channel', () => {
                const { atStart, changes } = projectNoteExpressionCurves({
                    note: channelTwoNote,
                    channelBend: [move(1, 8_191, 2, 1, true), move(1.5, 100, 12, 2, true), move(2, 0, 2, 1, true)],
                    startBeat: 0,
                    releaseFrame: frameAtBeat(3),
                    frameAtBeat,
                });

                expect(atStart).toBeUndefined();
                expect(changes.map((change) => [change.beat, change.expression.pitchBend])).toEqual([[1.5, 100]]);
                expect(changes[0]?.expression.pitchBendRangeSemitones).toBe(12);
            });

            it('starts a note under its own channel’s bend in force, not another channel’s later one', () => {
                const { atStart } = projectNoteExpressionCurves({
                    note: channelTwoNote,
                    channelBend: [move(0.2, 300, 12, 2, true), move(0.5, 8_191, 2, 1, true)],
                    startBeat: 1,
                    releaseFrame: frameAtBeat(3),
                    frameAtBeat,
                });

                expect(atStart).toEqual({ pressure: 10, slide: 64, pitchBend: 300, pitchBendRangeSemitones: 12 });
            });

            it('starts a note unbent when only another channel bent', () => {
                const { atStart, changes } = projectNoteExpressionCurves({
                    note: channelTwoNote,
                    channelBend: [move(0.5, 8_191, 2, 1, true)],
                    startBeat: 1,
                    releaseFrame: frameAtBeat(3),
                    frameAtBeat,
                });

                expect({ atStart, changes }).toEqual({ atStart: undefined, changes: [] });
            });

            it('gives an unscoped move (drawn, imported or an MPE master’s) to a note on any channel, at the move’s own range', () => {
                const { atStart, changes } = projectNoteExpressionCurves({
                    note: { pressure: 10, slide: 64, channel: 5 },
                    channelBend: [move(0.5, 1_000, 48, 0), move(2, 2_000, 48, 0)],
                    startBeat: 1,
                    releaseFrame: frameAtBeat(3),
                    frameAtBeat,
                });

                expect(atStart).toEqual({ pressure: 10, slide: 64, pitchBend: 1_000, pitchBendRangeSemitones: 48 });
                expect(changes.map((change) => [change.beat, change.expression.pitchBend])).toEqual([[2, 2_000]]);
            });

            it('starts a note under the later of an unscoped move and its own channel’s recorded move', () => {
                const drawnThenRecorded = projectNoteExpressionCurves({
                    note: { pressure: 10, slide: 64, channel: 0 },
                    channelBend: [move(0.5, 4_096, 2, 0), move(0.75, 8_191, 2, 0, true)],
                    startBeat: 1,
                    releaseFrame: frameAtBeat(3),
                    frameAtBeat,
                });
                const otherChannel = projectNoteExpressionCurves({
                    note: { pressure: 10, slide: 64, channel: 1 },
                    channelBend: [move(0.5, 4_096, 2, 0), move(0.75, 8_191, 2, 0, true)],
                    startBeat: 1,
                    releaseFrame: frameAtBeat(3),
                    frameAtBeat,
                });

                expect(drawnThenRecorded.atStart?.pitchBend).toBe(8_191);
                expect(otherChannel.atStart?.pitchBend).toBe(4_096);
            });

            it('finds the bend in force among many moves of other channels', () => {
                const others = Array.from({ length: 5_000 }, (_, index) =>
                    move(0.5 + index / 10_000, index, 2, 1 + (index % 3), true)
                );
                const { atStart } = projectNoteExpressionCurves({
                    note: { ...channelTwoNote, channel: 9 },
                    channelBend: [move(0.1, 77, 2, 9, true), ...others],
                    startBeat: 2,
                    releaseFrame: frameAtBeat(3),
                    frameAtBeat,
                });

                expect(atStart?.pitchBend).toBe(77);
            });

            it('lets a note with no stored channel hear the moves of every channel, scoped or not', () => {
                const { atStart, changes } = projectNoteExpressionCurves({
                    note: plainNote,
                    channelBend: [move(0.5, 300, 2, 3, true), move(1, 500, 2, 0, true), move(1.5, 700, 2, 1)],
                    startBeat: 0.75,
                    releaseFrame: frameAtBeat(3),
                    frameAtBeat,
                });

                expect(atStart?.pitchBend).toBe(300);
                expect(changes.map((change) => change.expression.pitchBend)).toEqual([500, 700]);
            });
        });

        it('moves a sounding note at each move strictly between its start and its release', () => {
            const { atStart, changes } = projectNoteExpressionCurves({
                note: plainNote,
                channelBend: [move(1, 8_191), move(2, 0), move(3, -4_096, 12)],
                startBeat: 0,
                releaseFrame: frameAtBeat(3),
                frameAtBeat,
            });

            expect(atStart).toBeUndefined();
            // The move on the release frame is dropped with the voice; pressure and slide stay the note's own.
            expect(changes).toEqual([
                {
                    beat: 1,
                    frame: frameAtBeat(1),
                    expression: { pressure: 10, slide: 64, pitchBend: 8_191, pitchBendRangeSemitones: 2 },
                },
                {
                    beat: 2,
                    frame: frameAtBeat(2),
                    expression: { pressure: 10, slide: 64, pitchBend: 0, pitchBendRangeSemitones: 2 },
                },
            ]);
        });

        it('starts a note on the bend in force at its start, the last move at or before the start frame', () => {
            const { atStart, changes } = projectNoteExpressionCurves({
                note: plainNote,
                channelBend: [move(0.5, 8_191), move(1, 4_096, 12), move(1.5, 0)],
                startBeat: 1,
                releaseFrame: frameAtBeat(3),
                frameAtBeat,
            });

            // The move on the start frame replaces the one before it: the note-on carries 4096 at 12.
            expect(atStart).toEqual({ pressure: 10, slide: 64, pitchBend: 4_096, pitchBendRangeSemitones: 12 });
            expect(changes.map((change) => [change.beat, change.expression.pitchBend])).toEqual([[1.5, 0]]);
        });

        it('leaves the glide of an MPE note intact under a stale centred bend from before it started', () => {
            const { atStart, changes } = projectNoteExpressionCurves({
                note: {
                    pitchBend: 0,
                    pitchBendRangeSemitones: 48,
                    expression: { pitchBend: [{ offsetBeats: 1, value: 4_000 }] },
                },
                channelBend: [move(0.5, 0)],
                startBeat: 1,
                releaseFrame: frameAtBeat(4),
                frameAtBeat,
            });

            // The note's own bend is the latest at its start, so the note-on keeps its scalar and the glide plays.
            expect(atStart).toBeUndefined();
            expect(changes).toEqual([
                {
                    beat: 2,
                    frame: frameAtBeat(2),
                    expression: {
                        pressure: undefined,
                        slide: undefined,
                        pitchBend: 4_000,
                        pitchBendRangeSemitones: 48,
                    },
                },
            ]);
        });

        it('starts a note with a bend of its own on that bend, whatever bend is in force, even on the start frame', () => {
            const note = { pitchBend: 1_000, pitchBendRangeSemitones: 48 };

            const before = projectNoteExpressionCurves({
                note,
                channelBend: [move(0.5, 2_000)],
                startBeat: 1,
                releaseFrame: frameAtBeat(4),
                frameAtBeat,
            });
            const onTheFrame = projectNoteExpressionCurves({
                note,
                channelBend: [move(1, 2_000)],
                startBeat: 1,
                releaseFrame: frameAtBeat(4),
                frameAtBeat,
            });

            expect(before).toEqual({ changes: [] });
            expect(onTheFrame).toEqual({ changes: [] });
        });

        it('starts a note with no bend of its own on the bend in force, at that move’s range', () => {
            const { atStart, changes } = projectNoteExpressionCurves({
                note: plainNote,
                channelBend: [move(0.5, 8_191, 12)],
                startBeat: 1,
                releaseFrame: frameAtBeat(4),
                frameAtBeat,
            });

            expect(atStart).toEqual({ pressure: 10, slide: 64, pitchBend: 8_191, pitchBendRangeSemitones: 12 });
            expect(changes).toEqual([]);
        });

        it('lets the later of a channel move and the note’s own bend point hold the bend and its range', () => {
            const { atStart, changes } = projectNoteExpressionCurves({
                note: {
                    pitchBend: 1_000,
                    pitchBendRangeSemitones: 48,
                    expression: {
                        pitchBend: [
                            { offsetBeats: 2, value: 2_000 },
                            { offsetBeats: 4, value: -1_000 },
                        ],
                    },
                },
                channelBend: [move(1, 8_191, 12), move(3, 0)],
                startBeat: 0,
                releaseFrame: frameAtBeat(6),
                frameAtBeat,
            });

            expect(atStart).toBeUndefined();
            // A move holds the bend until the note's next own point, and that point holds it until the next move.
            expect(
                changes.map((change) => [
                    change.beat,
                    change.expression.pitchBend,
                    change.expression.pitchBendRangeSemitones,
                ])
            ).toEqual([
                [1, 8_191, 12],
                [2, 2_000, 48],
                [3, 0, 2],
                [4, -1_000, 48],
            ]);
        });

        it('lets the note’s own bend point have the last word over a move on the same frame', () => {
            const { changes } = projectNoteExpressionCurves({
                note: { pitchBend: 1_000, expression: { pitchBend: [{ offsetBeats: 2, value: 2_000 }] } },
                channelBend: [move(2, 8_191)],
                startBeat: 0,
                releaseFrame: frameAtBeat(6),
                frameAtBeat,
            });

            expect(changes.map((change) => change.expression.pitchBend)).toEqual([2_000]);
        });

        it('holds a move’s bend over a later pressure point of the note, which is not a bend point', () => {
            const { changes } = projectNoteExpressionCurves({
                note: { pitchBend: 1_000, expression: { pressure: [{ offsetBeats: 3, value: 90 }] } },
                channelBend: [move(1, 8_191)],
                startBeat: 0,
                releaseFrame: frameAtBeat(6),
                frameAtBeat,
            });

            expect(
                changes.map((change) => [change.beat, change.expression.pressure, change.expression.pitchBend])
            ).toEqual([
                [1, undefined, 8_191],
                [3, 90, 8_191],
            ]);
        });

        it('keeps the note’s own bend until the first move arrives', () => {
            const { atStart, changes } = projectNoteExpressionCurves({
                note: { pitchBend: 1_000, pitchBendRangeSemitones: 48, expression: { pressure: [] } },
                channelBend: [move(2, 0)],
                startBeat: 0,
                releaseFrame: frameAtBeat(4),
                frameAtBeat,
            });

            expect(atStart).toBeUndefined();
            expect(changes.map((change) => change.expression.pitchBend)).toEqual([0]);
        });

        it('follows the move into a note a clip cut took the head off, from the cut start', () => {
            const { atStart } = projectNoteExpressionCurves({
                note: plainNote,
                channelBend: [move(1, 8_191)],
                startBeat: 2,
                beatsIntoNote: 1.5,
                releaseFrame: frameAtBeat(4),
                frameAtBeat,
            });

            expect(atStart?.pitchBend).toBe(8_191);
        });

        // A trimmed clip head carries its rows onto the head the cut note starts on (beat 2), each still saying
        // where it was recorded, as `projectChannelBend` lists them.
        it('starts a cut note on a channel move recorded after its scalar bend, before the cut', () => {
            const { atStart, changes } = projectNoteExpressionCurves({
                note: { pitchBend: 0, pitchBendRangeSemitones: 48 },
                channelBend: [carried(2, 1, 4_096)],
                startBeat: 2,
                beatsIntoNote: 2,
                releaseFrame: frameAtBeat(4),
                frameAtBeat,
            });

            expect(atStart?.pitchBend).toBe(4_096);
            expect(atStart?.pitchBendRangeSemitones).toBe(2);
            expect(changes).toEqual([]);
        });

        it('orders a frozen crop’s folded own bend against the carried channel move by their original moments', () => {
            const channelAfterOwn = projectNoteExpressionCurves({
                note: { pitchBend: 2_000, pitchBendRangeSemitones: 48 },
                channelBend: [carried(2, 1.5, 4_096)],
                startBeat: 2,
                recordedOwnBendBeat: 1.25,
                releaseFrame: frameAtBeat(4),
                frameAtBeat,
            });
            const ownAfterChannel = projectNoteExpressionCurves({
                note: { pitchBend: 3_000, pitchBendRangeSemitones: 48 },
                channelBend: [carried(2, 1.5, 4_096)],
                startBeat: 2,
                recordedOwnBendBeat: 1.75,
                releaseFrame: frameAtBeat(4),
                frameAtBeat,
            });

            expect(channelAfterOwn.atStart?.pitchBend).toBe(4_096);
            expect(channelAfterOwn.atStart?.pitchBendRangeSemitones).toBe(2);
            expect(ownAfterChannel.atStart).toBeUndefined();
            expect(ownAfterChannel.changes).toEqual([]);
        });

        it('keeps a cut note on its own bend point recorded after the channel move', () => {
            const { atStart } = projectNoteExpressionCurves({
                note: {
                    pitchBend: 0,
                    pitchBendRangeSemitones: 48,
                    expression: { pitchBend: [{ offsetBeats: 1.5, value: 1_000 }] },
                },
                channelBend: [carried(2, 1, 4_096)],
                startBeat: 2,
                beatsIntoNote: 2,
                releaseFrame: frameAtBeat(4),
                frameAtBeat,
            });

            expect(atStart).toEqual({
                pressure: undefined,
                slide: undefined,
                pitchBend: 1_000,
                pitchBendRangeSemitones: 48,
            });
        });

        it('starts a cut note on a channel move recorded after its own bend point', () => {
            const { atStart } = projectNoteExpressionCurves({
                note: {
                    pitchBend: 0,
                    pitchBendRangeSemitones: 48,
                    expression: { pitchBend: [{ offsetBeats: 0.5, value: 1_000 }] },
                },
                channelBend: [carried(2, 1, 4_096)],
                startBeat: 2,
                beatsIntoNote: 2,
                releaseFrame: frameAtBeat(4),
                frameAtBeat,
            });

            expect(atStart?.pitchBend).toBe(4_096);
            expect(atStart?.pitchBendRangeSemitones).toBe(2);
        });

        it('leaves a cut note with its own bend when a move was recorded on the frame of its bend point or its uncut start', () => {
            const onThePoint = projectNoteExpressionCurves({
                note: {
                    pitchBend: 0,
                    pitchBendRangeSemitones: 48,
                    expression: { pitchBend: [{ offsetBeats: 1, value: 1_000 }] },
                },
                channelBend: [carried(2, 1, 4_096)],
                startBeat: 2,
                beatsIntoNote: 2,
                releaseFrame: frameAtBeat(4),
                frameAtBeat,
            });
            const onTheUncutStart = projectNoteExpressionCurves({
                note: { pitchBend: 0, pitchBendRangeSemitones: 48 },
                channelBend: [carried(2, 1, 4_096)],
                startBeat: 2,
                beatsIntoNote: 1,
                releaseFrame: frameAtBeat(4),
                frameAtBeat,
            });

            expect(onThePoint.atStart?.pitchBend).toBe(1_000);
            expect(onTheUncutStart.atStart).toBeUndefined();
        });

        it('keeps a cut note on its scalar bend when the channel move was recorded before the uncut start', () => {
            const { atStart } = projectNoteExpressionCurves({
                note: { pitchBend: 0, pitchBendRangeSemitones: 48 },
                channelBend: [carried(2, 0.5, 4_096)],
                startBeat: 2,
                beatsIntoNote: 1,
                releaseFrame: frameAtBeat(4),
                frameAtBeat,
            });

            expect(atStart).toBeUndefined();
        });

        it('interleaves the moves with the curve points of the note in time order', () => {
            const { changes } = projectNoteExpressionCurves({
                note: { pressure: 10, expression: { pressure: [{ offsetBeats: 1.5, value: 90 }] } },
                channelBend: [move(1, 8_191), move(3, 0)],
                startBeat: 0,
                releaseFrame: frameAtBeat(4),
                frameAtBeat,
            });

            // The pressure point between the two moves carries the bend then in force, and the move after
            // it carries the pressure the point left.
            expect(
                changes.map((change) => [change.beat, change.expression.pressure, change.expression.pitchBend])
            ).toEqual([
                [1, 10, 8_191],
                [1.5, 90, 8_191],
                [3, 90, 0],
            ]);
        });

        it('collapses moves that share a frame to the last in posting order', () => {
            const { changes } = projectNoteExpressionCurves({
                note: plainNote,
                // Two moves on one frame: the later in posting order wins, as the instrument ends on it.
                channelBend: [move(1, 100), { ...move(1, 200), beat: 1.00001 }, move(2, 300)],
                startBeat: 0,
                releaseFrame: frameAtBeat(4),
                frameAtBeat,
            });

            expect(changes.map((change) => [change.frame, change.expression.pitchBend])).toEqual([
                [frameAtBeat(1), 200],
                [frameAtBeat(2), 300],
            ]);
        });

        describe('noteStartOnly switch rows', () => {
            const switchMove = (
                beat: number,
                value: number,
                rangeSemitones = 2,
                channel = 0,
                channelScoped = false
            ) => ({
                ...move(beat, value, rangeSemitones, channel, channelScoped),
                noteStartOnly: true as const,
            });

            it('keeps a note held across an MPE off-to-on switch at its pre-switch bend while new notes start at the switch value', () => {
                const channelBend = [
                    move(0, 4_096, 2, 1, true),
                    switchMove(2, 0, 2, 0, false),
                    move(2.5, -2_048, 2, 0, false),
                ];

                const held = projectNoteExpressionCurves({
                    note: { pressure: 10, slide: 64, channel: 1 },
                    channelBend,
                    startBeat: 1,
                    releaseFrame: frameAtBeat(3),
                    frameAtBeat,
                });
                const struckAtSwitchCh1 = projectNoteExpressionCurves({
                    note: { pressure: 10, slide: 64, channel: 1 },
                    channelBend,
                    startBeat: 2,
                    releaseFrame: frameAtBeat(3),
                    frameAtBeat,
                });
                const struckAfterSwitchCh2 = projectNoteExpressionCurves({
                    note: { pressure: 10, slide: 64, channel: 2 },
                    channelBend,
                    startBeat: 2.2,
                    releaseFrame: frameAtBeat(3),
                    frameAtBeat,
                });

                expect(held.atStart?.pitchBend).toBe(4_096);
                expect(held.changes.map((change) => [change.beat, change.expression.pitchBend])).toEqual([
                    [2.5, -2_048],
                ]);
                expect(struckAtSwitchCh1.atStart?.pitchBend).toBe(0);
                expect(struckAfterSwitchCh2.atStart?.pitchBend).toBe(0);
            });

            it('keeps a note held across an MPE on-to-off switch at its pre-switch bend while new notes start under the channel wheel', () => {
                const channelBend = [
                    move(0, 4_096, 2, 0, false),
                    switchMove(2, 0, 2, 0, false),
                    switchMove(2, 4_096, 2, 0, true),
                    switchMove(2, -1_024, 2, 2, true),
                    move(2.5, 512, 2, 2, true),
                ];

                const heldWithoutOwn = projectNoteExpressionCurves({
                    note: { pressure: 10, slide: 64, channel: 2 },
                    channelBend,
                    startBeat: 1,
                    releaseFrame: frameAtBeat(3),
                    frameAtBeat,
                });
                const heldWithOwn = projectNoteExpressionCurves({
                    note: {
                        pressure: 10,
                        slide: 64,
                        channel: 2,
                        pitchBend: 1_500,
                        pitchBendRangeSemitones: 48,
                    },
                    channelBend,
                    startBeat: 1,
                    releaseFrame: frameAtBeat(3),
                    frameAtBeat,
                });
                const struckAtSwitchCh2 = projectNoteExpressionCurves({
                    note: { pressure: 10, slide: 64, channel: 2 },
                    channelBend,
                    startBeat: 2,
                    releaseFrame: frameAtBeat(3),
                    frameAtBeat,
                });
                const struckAtSwitchCh3 = projectNoteExpressionCurves({
                    note: { pressure: 10, slide: 64, channel: 3 },
                    channelBend,
                    startBeat: 2,
                    releaseFrame: frameAtBeat(3),
                    frameAtBeat,
                });

                expect(heldWithoutOwn.atStart?.pitchBend).toBe(4_096);
                expect(heldWithoutOwn.changes.map((change) => [change.beat, change.expression.pitchBend])).toEqual([
                    [2.5, 512],
                ]);
                expect(heldWithOwn.atStart).toBeUndefined();
                expect(heldWithOwn.changes.map((change) => [change.beat, change.expression.pitchBend])).toEqual([
                    [2.5, 512],
                ]);
                expect(struckAtSwitchCh2.atStart?.pitchBend).toBe(-1_024);
                expect(struckAtSwitchCh3.atStart?.pitchBend).toBe(0);
            });

            it('ignores switch rows after a cut note’s uncut start when playback starts past the switch', () => {
                const { atStart } = projectNoteExpressionCurves({
                    note: { pressure: 10, slide: 64, channel: 1 },
                    channelBend: [move(0, 4_096, 2, 1, true), switchMove(2, 0, 2, 0, false)],
                    startBeat: 2.5,
                    beatsIntoNote: 1.5,
                    releaseFrame: frameAtBeat(4),
                    frameAtBeat,
                });

                expect(atStart?.pitchBend).toBe(4_096);
            });
        });
    });

    describe('on a looping clip whose head is cut a loop or more past its anchor', () => {
        // The uncut source: loop [0, 4) of content anchored at timeline 1 and
        // first trimmed to 3, wrapping at timeline 5, 9, 13 and 17. Delete Time
        // over [1, 9.5) opens the clip on content 0.5 at timeline 1. The only
        // bend row, at content 3.5, played at timeline 8.5 in the pass before.
        const uncut = {
            startBeat: 3,
            endBeat: 19,
            midiOffsetBeats: 2,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 1,
        };
        const excised = { ...uncut, startBeat: 1, endBeat: 10.5, midiOffsetBeats: 8.5, loopOriginBeat: -7.5 };
        const excisedShiftBeats = 8.5;
        const pitchBends = [{ id: 'pass-before', beat: 3.5, value: 6_000, channel: 0 }];

        const channelBendOf = (clip: typeof uncut) =>
            projectChannelBend({ clips: [{ clip, controlChanges: [], pitchBends }], frameAtBeat });

        /** The note-on expression of a note at content `contentBeat`, held two beats from its uncut start. */
        function startOf(
            clip: typeof uncut,
            note: { pitchBend?: number },
            noteStartBeat: number,
            playedFromBeat = noteStartBeat
        ) {
            return projectNoteExpressionCurves({
                note: { pressure: 10, slide: 64, channel: 0, ...note },
                channelBend: channelBendOf(clip),
                startBeat: playedFromBeat,
                beatsIntoNote: playedFromBeat - noteStartBeat,
                releaseFrame: frameAtBeat(noteStartBeat + 2),
                frameAtBeat,
            }).atStart;
        }

        it('starts a note with no bend of its own under the bend the pass before left, as the uncut clip does', () => {
            // Content 1.5: timeline 2 on the excised clip, 10.5 on the uncut one.
            const excisedStart = startOf(excised, {}, 2);

            expect(excisedStart).toEqual({ pressure: 10, slide: 64, pitchBend: 6_000, pitchBendRangeSemitones: 2 });
            expect(excisedStart).toEqual(startOf(uncut, {}, 2 + excisedShiftBeats));
        });

        it('keeps a note struck after the cut on its own bend, since the pass before bent the channel earlier', () => {
            expect(startOf(excised, { pitchBend: 2_000 }, 2)).toBeUndefined();
            expect(startOf(uncut, { pitchBend: 2_000 }, 2 + excisedShiftBeats)).toBeUndefined();
        });

        it('keeps a note the cut took the head off on the bend it was struck with before the cut', () => {
            // Struck at content 0.1, timeline 0.6 before the excised head and 9.1
            // on the uncut clip: after the pass before's bend at 8.5.
            expect(startOf(excised, { pitchBend: 2_000 }, 0.6, 1)).toBeUndefined();
            expect(
                startOf(uncut, { pitchBend: 2_000 }, 0.6 + excisedShiftBeats, 1 + excisedShiftBeats)
            ).toBeUndefined();
        });
    });
});
