import { describe, expect, it } from 'vitest';

import { type MidiNote } from '../../../models/MidiNote';
import { SAME_BEAT_TOLERANCE } from '../../../models/SameBeatTolerance';
import { projectMidiClipPlayback } from '../projectMidiClipPlayback';

function kick(startBeat: number, duration: number): MidiNote {
    return { id: 'kick', pitch: 36, startBeat, duration, velocity: 100 };
}

describe('projectMidiClipPlayback', () => {
    it('plays a sustain lift on the clip closing line on the clip end, but no note that starts there', () => {
        const played = projectMidiClipPlayback({
            notes: [kick(0, 4), kick(4, 1)],
            controlChanges: [
                { id: 'down', controller: 64, value: 127, beat: 0, channel: 0 },
                { id: 'lift', controller: 64, value: 0, beat: 4, channel: 0 },
            ],
            clip: { id: 'clip', startBeat: 1, endBeat: 5 },
        });

        expect(played.notes.map(({ startBeat, duration }) => [startBeat, duration])).toEqual([[1, 4]]);
        expect(played.controlChanges).toEqual([
            { id: 'down', controller: 64, value: 127, beat: 1, channel: 0 },
            { id: 'lift', controller: 64, value: 0, beat: 5, channel: 0 },
        ]);
    });

    it('plays a looped third-of-a-beat kick that ends on the loop end once per pass, with no phantom hit', () => {
        const { notes } = projectMidiClipPlayback({
            notes: [kick(11 / 3, 1 / 3)],
            controlChanges: [],
            clip: { id: 'clip', startBeat: 4, endBeat: 12, loopEnabled: true, loopLength: 4 },
        });

        expect(notes).toHaveLength(2);
        expect(notes[0]?.startBeat).toBeCloseTo(4 + 11 / 3, 12);
        expect(notes[1]?.startBeat).toBeCloseTo(8 + 11 / 3, 12);
        expect(notes.every((played) => played.duration > SAME_BEAT_TOLERANCE)).toBe(true);
    });

    it('plays a note once per pass when a trim leaves its start a float residue below a loop length', () => {
        // trimClipStart stores 10/3 - 8/3 as the content offset of a clip trimmed from 8/3 to 10/3.
        const { notes } = projectMidiClipPlayback({
            notes: [kick(2 / 3, 1 / 3)],
            controlChanges: [],
            clip: {
                id: 'clip',
                startBeat: 10 / 3,
                endBeat: 10 / 3 + 8,
                loopEnabled: true,
                loopLength: 4,
                midiOffsetBeats: 10 / 3 - 8 / 3,
            },
        });

        expect(notes).toHaveLength(2);
        expect(notes[0]?.startBeat).toBeCloseTo(10 / 3, 12);
        expect(notes[1]?.startBeat).toBeCloseTo(10 / 3 + 4, 12);
        expect(notes.every((played) => played.duration > SAME_BEAT_TOLERANCE)).toBe(true);
    });

    it('still starts a note that begins a real 1e-6 beats before the loop end there and wraps its tail', () => {
        const { notes } = projectMidiClipPlayback({
            notes: [kick(4 - 1e-6, 0.5)],
            controlChanges: [],
            clip: { id: 'clip', startBeat: 0, endBeat: 8, loopEnabled: true, loopLength: 4 },
        });

        const [firstTail, firstHead, secondTail, secondHead] = notes;
        expect(notes).toHaveLength(4);
        expect(firstTail?.startBeat).toBe(0);
        expect(firstTail?.duration).toBeCloseTo(0.5 - 1e-6, 12);
        expect(firstHead?.startBeat).toBeCloseTo(4 - 1e-6, 12);
        expect(firstHead?.duration).toBeCloseTo(1e-6, 12);
        expect(secondTail?.startBeat).toBe(4);
        expect(secondHead?.startBeat).toBeCloseTo(8 - 1e-6, 12);
    });

    describe.each([3, 5, 6, 7, 10, 12])('a looped clip trimmed on a grid of %i steps per beat', (division) => {
        const LOOP_LENGTHS = [4, 10 / 3, 3.75, 2.4, 1];
        const PASSES = 3;
        const MICRO = 1e6;

        function microBeats(beats: number): number {
            return Math.round(beats * MICRO);
        }

        it.each(LOOP_LENGTHS)(
            'plays every note once per pass with no residue segment for a loop of %d beats',
            (loopLength) => {
                const loopMicro = microBeats(loopLength);
                const noteSteps = Array.from({ length: Math.ceil(loopLength * division) * 2 }, (_, step) => step);
                // One pitch per note, so a segment is attributed to its note by pitch.
                const stored = noteSteps.map((step): MidiNote => ({
                    id: `note-${step}`,
                    pitch: 20 + step,
                    startBeat: step / division,
                    duration: 1 / division,
                    velocity: 100,
                }));
                const trims = [1, 2, 3, 5, 7].map((trimSteps) => ({
                    clipStart: (division + trimSteps) / division,
                    offset: (division + trimSteps) / division - 1,
                }));

                for (const { clipStart, offset } of trims) {
                    const { notes: played } = projectMidiClipPlayback({
                        notes: stored,
                        controlChanges: [],
                        clip: {
                            id: 'clip',
                            startBeat: clipStart,
                            endBeat: clipStart + PASSES * loopLength,
                            loopEnabled: true,
                            loopLength,
                            midiOffsetBeats: offset,
                        },
                    });

                    expect(played.every((segment) => segment.duration > SAME_BEAT_TOLERANCE)).toBe(true);

                    for (const note of stored) {
                        const relativeMicro = microBeats(note.startBeat - offset);
                        if (relativeMicro >= loopMicro) {
                            continue;
                        }
                        const headOffset = (((relativeMicro % loopMicro) + loopMicro) % loopMicro) / MICRO;
                        for (let pass = 0; pass < PASSES; pass++) {
                            const headBeat = clipStart + pass * loopLength + headOffset;
                            const heads = played.filter(
                                (segment) =>
                                    segment.pitch === note.pitch && Math.abs(segment.startBeat - headBeat) < 1e-6
                            );
                            expect(heads, `pass ${pass} of the note at ${note.startBeat}`).toHaveLength(1);
                        }
                    }
                }
            }
        );
    });
    it('plays a looping clip cut off its loop grid on the source passes', () => {
        // A loop [0, 4) anchored at 0 and played to 16, cut off its grid at 6:
        // the split's right fragment (the source trimmed to 6, rows untouched)
        // and a start trim to 6 (offset wrapped to 2, rows ridden by −4) play
        // every beat from 8 on as the uncut clip does — the held row whole,
        // the seam row cut and re-struck on the source's seams.
        const rows = (shiftBeats: number): MidiNote[] => [
            { id: 'held', pitch: 60, startBeat: 1.5 + shiftBeats, duration: 1, velocity: 100 },
            { id: 'seam', pitch: 64, startBeat: 3.5 + shiftBeats, duration: 1, velocity: 100 },
        ];
        const playedFromBeatEight = (startBeat: number, midiOffsetBeats: number, shiftBeats: number) =>
            projectMidiClipPlayback({
                notes: rows(shiftBeats),
                controlChanges: [],
                clip: {
                    id: 'clip',
                    startBeat,
                    endBeat: 16,
                    midiOffsetBeats,
                    loopEnabled: true,
                    loopLength: 4,
                    loopOriginBeat: 0,
                },
            })
                .notes.filter((played) => played.startBeat >= 8)
                .map(({ pitch, startBeat, duration }) => [pitch, startBeat, duration])
                .toSorted((left, right) => left[1]! - right[1]!);

        const uncut = playedFromBeatEight(0, 0, 0);
        expect(uncut).toEqual([
            [64, 8, 0.5],
            [60, 9.5, 1],
            [64, 11.5, 0.5],
            [64, 12, 0.5],
            [60, 13.5, 1],
            [64, 15.5, 0.5],
        ]);
        expect(playedFromBeatEight(6, 6, 0)).toEqual(uncut);
        expect(playedFromBeatEight(6, 2, -4)).toEqual(uncut);
    });
    it('places a looped note and controller at the same non-dyadic content beat on bit-identical beats for export', () => {
        const played = projectMidiClipPlayback({
            notes: [kick(0.1166875, 0.25)],
            controlChanges: [{ id: 'mod', controller: 1, value: 64, beat: 0.1166875, channel: 0 }],
            clip: { id: 'clip', startBeat: 0.3, endBeat: 4.3, loopEnabled: true, loopLength: 2 },
        });

        expect(played.notes.map((note) => note.startBeat)).toEqual([0.4166875, 2.4166874999999997]);
        expect(played.controlChanges.map((cc) => cc.beat)).toEqual(played.notes.map((note) => note.startBeat));
    });

    it('drops sub-noise trailing wrapped windows on anchored loop ends while keeping closing lifts', () => {
        const decimalPlayed = projectMidiClipPlayback({
            notes: [kick(0.35, 0.1)],
            controlChanges: [
                { id: 'cc', controller: 1, value: 64, beat: 0.35, channel: 0 },
                { id: 'lift', controller: 64, value: 0, beat: 1.05, channel: 0 },
            ],
            clip: {
                id: 'decimal-clip',
                startBeat: 0.35,
                endBeat: 1.4,
                loopOriginBeat: 0.7,
                loopLength: 0.7,
                midiOffsetBeats: 0,
                loopEnabled: true,
            },
        });
        expect(decimalPlayed.notes.map((note) => note.startBeat)).toEqual([0.7]);
        expect(decimalPlayed.controlChanges.map(({ id, beat }) => [id, beat])).toEqual([
            ['cc', 0.35],
            ['cc', 0.7],
            ['cc', 0.35 + 0.7],
            ['lift', 1.4],
        ]);

        const thirdPlayed = projectMidiClipPlayback({
            notes: [kick(1 / 3 - 0.1, 0.05)],
            controlChanges: [
                { id: 'cc', controller: 1, value: 64, beat: 1 / 3 - 0.1, channel: 0 },
                { id: 'lift', controller: 64, value: 0, beat: 2 / 3 - 0.1, channel: 0 },
            ],
            clip: {
                id: 'third-clip',
                startBeat: 0.1,
                endBeat: 1,
                loopOriginBeat: 1 / 3,
                loopLength: 1 / 3,
                midiOffsetBeats: 0,
                loopEnabled: true,
            },
        });
        expect(thirdPlayed.notes.map((note) => note.startBeat)).toEqual([1 / 3, 2 / 3]);
        expect(thirdPlayed.controlChanges.map(({ id, beat }) => [id, beat])).toEqual([
            ['cc', 0.1],
            ['cc', 1 / 3],
            ['cc', 0.1 + 1 / 3],
            ['cc', 2 / 3],
            ['cc', 0.1 + 2 / 3],
            ['lift', 1],
        ]);

        const leftwardSeamPlayed = projectMidiClipPlayback({
            notes: [kick(0.6, 0.1)],
            controlChanges: [{ id: 'cc', controller: 1, value: 64, beat: 0.6, channel: 0 }],
            clip: {
                id: 'leftward-seam-clip',
                startBeat: 0.3,
                endBeat: 0.9,
                loopOriginBeat: 0.9,
                loopLength: 0.3,
                midiOffsetBeats: 0,
                loopEnabled: true,
            },
        });
        expect(leftwardSeamPlayed.notes.map((note) => note.startBeat)).toEqual([0.3, 0.6]);
        expect(leftwardSeamPlayed.controlChanges.map((cc) => cc.beat)).toEqual([0.3, 0.6]);
    });

    it('drops sub-noise trailing loop passes on unanchored and head-anchored decimal clips without a phantom 3rd note', () => {
        const unanchoredDecimal = projectMidiClipPlayback({
            notes: [kick(0.3, 0.1)],
            controlChanges: [{ id: 'cc', controller: 1, value: 64, beat: 0.3, channel: 0 }],
            clip: {
                id: 'unanchored-decimal',
                startBeat: 0.3,
                endBeat: 0.9,
                midiOffsetBeats: 0.3,
                loopEnabled: true,
                loopLength: 0.3,
            },
        });
        expect(unanchoredDecimal.notes.map((note) => note.startBeat)).toEqual([0.3, 0.6]);
        expect(unanchoredDecimal.controlChanges.map((cc) => cc.beat)).toEqual([0.3, 0.6]);

        const headAnchoredDecimal = projectMidiClipPlayback({
            notes: [kick(0.3, 0.1)],
            controlChanges: [{ id: 'cc', controller: 1, value: 64, beat: 0.3, channel: 0 }],
            clip: {
                id: 'head-anchored-decimal',
                startBeat: 0.3,
                endBeat: 0.9,
                loopOriginBeat: 0.3,
                midiOffsetBeats: 0.3,
                loopEnabled: true,
                loopLength: 0.3,
            },
        });
        expect(headAnchoredDecimal.notes.map((note) => note.startBeat)).toEqual([0.3, 0.6]);
        expect(headAnchoredDecimal.controlChanges.map((cc) => cc.beat)).toEqual([0.3, 0.6]);
    });

    it('keeps (4e-11, 1e-9] trailing loop passes for both notes and controllers on unanchored and headOnSeam clips', () => {
        const unanchoredTrailing = projectMidiClipPlayback({
            notes: [kick(0, 0.1)],
            controlChanges: [{ id: 'cc', controller: 1, value: 64, beat: 0, channel: 0 }],
            clip: {
                id: 'unanchored-trailing',
                startBeat: 0,
                endBeat: 2 + 5e-10,
                midiOffsetBeats: 0,
                loopEnabled: true,
                loopLength: 2,
            },
        });
        expect(unanchoredTrailing.notes.map((note) => note.startBeat)).toEqual([0, 2]);
        expect(unanchoredTrailing.controlChanges.map((cc) => cc.beat)).toEqual([0, 2]);

        const headOnSeamTrailing = projectMidiClipPlayback({
            notes: [kick(4 - 1e-10, 0.02)],
            controlChanges: [{ id: 'cc', controller: 1, value: 64, beat: 4 - 1e-10, channel: 0 }],
            clip: {
                id: 'head-on-seam-trailing',
                startBeat: 2 - 1e-10,
                endBeat: 4 - 5e-11,
                loopOriginBeat: 0,
                midiOffsetBeats: 4 - 1e-10,
                loopEnabled: true,
                loopLength: 2,
            },
        });
        expect(headOnSeamTrailing.notes.map((note) => note.startBeat)).toEqual([2 - 1e-10, 4 - 1e-10]);
        expect(headOnSeamTrailing.controlChanges.map((cc) => cc.beat)).toEqual([2 - 1e-10, 4 - 1e-10]);
    });

    it('drops sub-noise (<= 1e-12) wrapped segments for both notes and controllers on headOnSeam clips', () => {
        const positiveClip = {
            id: 'pos-subnoise-wrap',
            startBeat: 2 + 1e-10,
            endBeat: 4 + 5e-13,
            loopOriginBeat: 0,
            midiOffsetBeats: 4 + 1e-10,
            loopEnabled: true,
            loopLength: 2,
        };
        const positiveZeroDuration = projectMidiClipPlayback({
            notes: [kick(2, 0)],
            controlChanges: [{ id: 'cc', controller: 1, value: 64, beat: 2, channel: 0 }],
            clip: positiveClip,
        });
        expect(positiveZeroDuration.notes).toEqual([]);
        expect(positiveZeroDuration.controlChanges).toEqual([
            { id: 'cc', controller: 1, value: 64, beat: 2 + 1e-10, channel: 0 },
        ]);

        const positiveDuration = projectMidiClipPlayback({
            notes: [kick(2, 0.05), kick(2 + 1e-10, 0.05)],
            controlChanges: [{ id: 'cc', controller: 1, value: 64, beat: 2, channel: 0 }],
            clip: positiveClip,
        });
        expect(positiveDuration.notes.map((n) => n.startBeat)).toEqual([2 + 1e-10]);
        expect(positiveDuration.controlChanges.map((cc) => cc.beat)).toEqual([2 + 1e-10]);

        const negativeClip = {
            id: 'neg-subnoise-wrap',
            startBeat: 2 - 1e-10,
            endBeat: 4 + 5e-13,
            loopOriginBeat: 0,
            midiOffsetBeats: 0,
            loopEnabled: true,
            loopLength: 2,
        };
        const negativeZeroDuration = projectMidiClipPlayback({
            notes: [kick(-2 + 1e-10, 0)],
            controlChanges: [{ id: 'cc', controller: 1, value: 64, beat: -2 + 1e-10, channel: 0 }],
            clip: negativeClip,
        });
        expect(negativeZeroDuration.notes.map((n) => n.startBeat)).toEqual([2]);
        expect(negativeZeroDuration.controlChanges.map((cc) => cc.beat)).toEqual([2 - 1e-10, 2, 4 - 1e-10]);

        const negativeDuration = projectMidiClipPlayback({
            notes: [kick(-2 + 1e-10, 0.05)],
            controlChanges: [],
            clip: negativeClip,
        });
        expect(negativeDuration.notes.map((n) => n.startBeat)).toEqual([2]);
    });

    it('clamps float-drift sub-tolerance wrapped starts onto wrappedStartBeat identically for notes and controllers', () => {
        const played = projectMidiClipPlayback({
            notes: [kick(-0.2 - 5e-10, 0.05), kick(-0.2 - 1e-10, 0.05)],
            controlChanges: [{ id: 'cc-sub', controller: 1, value: 64, beat: -0.2 - 5e-10, channel: 0 }],
            clip: {
                id: 'decimal-pos-subtol',
                startBeat: 0.3 + 1e-10,
                endBeat: 0.65,
                loopOriginBeat: 0,
                midiOffsetBeats: 0.1,
                loopEnabled: true,
                loopLength: 0.3,
            },
        });

        expect(played.notes.map((n) => n.startBeat)).toEqual([0.3 + 1e-10, 0.6, 0.3 + 1e-10, 0.6]);
        expect(played.notes.filter((n) => n.beatsIntoNote === undefined).map((n) => n.startBeat)).toEqual([0.6, 0.6]);
        expect(played.controlChanges.map((cc) => cc.beat)).toEqual([0.3 + 1e-10, 0.6, 0.6 + 1e-10]);
    });
});

describe('projectMidiClipPlayback on a triplet loop far along the timeline', () => {
    it('plays one note and one controller move per whole loop and none for a rounding pass', () => {
        const mismatches: Array<{ startSteps: number; loopSteps: number; loops: number; played: number[] }> = [];
        for (let startSteps = 0; startSteps < 6; startSteps++) {
            for (let loopSteps = 1; loopSteps <= 4; loopSteps++) {
                for (let loops = 2; loops <= 12; loops++) {
                    const played = projectMidiClipPlayback({
                        notes: [kick(0, 0.25)],
                        controlChanges: [{ id: 'move', controller: 1, value: 64, beat: 0, channel: 0 }],
                        clip: {
                            id: 'clip',
                            startBeat: 10_000 + startSteps / 3,
                            endBeat: 10_000 + (startSteps + loops * loopSteps) / 3,
                            loopEnabled: true,
                            loopLength: loopSteps / 3,
                        },
                    });
                    const counts = [played.notes.length, played.controlChanges.length];
                    if (counts[0] !== loops || counts[1] !== loops) {
                        mismatches.push({ startSteps, loopSteps, loops, played: counts });
                    }
                }
            }
        }
        expect(mismatches).toEqual([]);
    });
});
