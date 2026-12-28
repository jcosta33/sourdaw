import { describe, it, expect, beforeEach } from 'vitest';

import { isValidMidiNoteExpression } from '../../../models/MidiNote';
import { SAME_BEAT_TOLERANCE } from '../../../models/SameBeatTolerance';
import { midiStore } from '../../../stores/midiStore';
import { restoreMidiNoteMembershipIfUnchanged } from '../../midiNoteCrud/restoreMidiNoteMembershipIfUnchanged';
import { joinNotes } from '../joinNotes';

function note(id: string, pitch: number, startBeat: number, duration: number) {
    return {
        id,
        pitch,
        startBeat,
        duration,
        velocity: 100,
    };
}

describe('joinNotes', () => {
    beforeEach(() => {
        midiStore.set({
            notesByClipId: {
                clip1: [
                    note('a', 60, 0, 1),
                    note('b', 60, 1, 1),
                    note('c', 60, 3, 1), // gap
                    note('d', 64, 0, 1), // different pitch
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
    });

    it('should merge adjacent same-pitch selected notes', () => {
        joinNotes('clip1', ['a', 'b']);
        const notes = midiStore.value?.notesByClipId.clip1;
        expect(notes?.length).toBe(3);
        const joined = notes?.find((node) => node.startBeat === 0 && node.pitch === 60);
        expect(joined?.duration).toBe(2);
        expect(notes?.find((node) => node.id === 'c')).toBeDefined();
        expect(notes?.find((node) => node.id === 'd')).toBeDefined();
    });

    it('retains each joined note expression at its performed position and bend depth', () => {
        midiStore.set({
            notesByClipId: {
                clip1: [
                    {
                        ...note('a', 60, 0, 1),
                        velocity: 54,
                        pressure: 10,
                        slide: 12,
                        pitchBend: 4096,
                        pitchBendRangeSemitones: 12,
                        expression: {
                            pressure: [{ offsetBeats: 0.5, value: 20 }],
                            slide: [{ offsetBeats: 0.5, value: 22 }],
                            pitchBend: [{ offsetBeats: 0.5, value: 2048 }],
                        },
                    },
                    {
                        ...note('b', 60, 1, 1),
                        velocity: 99,
                        pressure: 80,
                        slide: 82,
                        pitchBend: 2048,
                        pitchBendRangeSemitones: 48,
                        expression: {
                            pressure: [{ offsetBeats: 0.5, value: 100 }],
                            slide: [{ offsetBeats: 0.5, value: 102 }],
                            pitchBend: [{ offsetBeats: 0.5, value: 1024 }],
                        },
                    },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        joinNotes('clip1', ['a', 'b']);
        const joined = midiStore.value?.notesByClipId.clip1?.[0];
        expect(joined).toMatchObject({
            id: 'a',
            velocity: 54,
            duration: 2,
            pressure: 10,
            slide: 12,
            pitchBend: 1024,
            pitchBendRangeSemitones: 48,
            expression: {
                pressure: [
                    { offsetBeats: 0.5, value: 20 },
                    { offsetBeats: 1, value: 80 },
                    { offsetBeats: 1.5, value: 100 },
                ],
                slide: [
                    { offsetBeats: 0.5, value: 22 },
                    { offsetBeats: 1, value: 82 },
                    { offsetBeats: 1.5, value: 102 },
                ],
                pitchBend: [
                    { offsetBeats: 0.5, value: 512 },
                    { offsetBeats: 1, value: 2048 },
                    { offsetBeats: 1.5, value: 1024 },
                ],
            },
        });
    });

    it('keeps scalar-only transitions and an earlier curve when the later note has no curve', () => {
        midiStore.set({
            notesByClipId: {
                clip1: [
                    {
                        ...note('a', 60, 0, 1),
                        pressure: 10,
                        expression: { pressure: [{ offsetBeats: 0.5, value: 20 }] },
                    },
                    { ...note('b', 60, 1, 1), pressure: 80 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        joinNotes('clip1', ['a', 'b']);
        const joined = midiStore.value?.notesByClipId.clip1?.[0];
        expect(joined?.pressure).toBe(10);
        expect(joined?.expression?.pressure).toEqual([
            { offsetBeats: 0.5, value: 20 },
            { offsetBeats: 1, value: 80 },
        ]);
        expect(isValidMidiNoteExpression(joined?.expression, joined?.duration ?? 0)).toBe(true);
    });

    it('resets every absent later onset scalar before that note’s first expression point', () => {
        midiStore.set({
            notesByClipId: {
                clip1: [
                    {
                        ...note('a', 60, 0, 1),
                        pressure: 90,
                        slide: 70,
                        pitchBend: 4096,
                        pitchBendRangeSemitones: 12,
                    },
                    {
                        ...note('b', 60, 1, 1),
                        pitchBendRangeSemitones: 48,
                        expression: {
                            pressure: [{ offsetBeats: 0.5, value: 20 }],
                            slide: [{ offsetBeats: 0.5, value: 30 }],
                            pitchBend: [{ offsetBeats: 0.5, value: 1024 }],
                        },
                    },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        joinNotes('clip1', ['a', 'b']);
        const joined = midiStore.value?.notesByClipId.clip1?.[0];
        expect(joined?.expression).toEqual({
            pressure: [
                { offsetBeats: 1, value: 0 },
                { offsetBeats: 1.5, value: 20 },
            ],
            slide: [
                { offsetBeats: 1, value: 64 },
                { offsetBeats: 1.5, value: 30 },
            ],
            pitchBend: [
                { offsetBeats: 1, value: 0 },
                { offsetBeats: 1.5, value: 1024 },
            ],
        });
    });

    it('keeps explicit minimum slide distinct from a following absent neutral slide', () => {
        midiStore.set({
            notesByClipId: {
                clip1: [{ ...note('a', 60, 0, 1), slide: 0 }, note('b', 60, 1, 1)],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        joinNotes('clip1', ['a', 'b']);
        const joined = midiStore.value?.notesByClipId.clip1?.[0];
        expect(joined?.slide).toBe(0);
        expect(joined?.expression?.slide).toEqual([{ offsetBeats: 1, value: 64 }]);
    });

    it('normalizes zero-range bend scalars and curves to finite zero', () => {
        midiStore.set({
            notesByClipId: {
                clip1: [
                    {
                        ...note('a', 60, 0, 1),
                        pitchBend: 4096,
                        pitchBendRangeSemitones: 0,
                        expression: { pitchBend: [{ offsetBeats: 0.5, value: 2048 }] },
                    },
                    {
                        ...note('b', 60, 1, 1),
                        pitchBend: -4096,
                        pitchBendRangeSemitones: 0,
                        expression: { pitchBend: [{ offsetBeats: 0.5, value: -2048 }] },
                    },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        joinNotes('clip1', ['a', 'b']);
        const joined = midiStore.value?.notesByClipId.clip1?.[0];
        expect(joined?.pitchBendRangeSemitones).toBe(0);
        expect(joined?.pitchBend).toBe(0);
        expect(joined?.expression?.pitchBend).toEqual([
            { offsetBeats: 0.5, value: 0 },
            { offsetBeats: 1, value: 0 },
            { offsetBeats: 1.5, value: 0 },
        ]);
        expect(isValidMidiNoteExpression(joined?.expression, joined?.duration ?? 0)).toBe(true);
    });

    it('does not retain a first-note point suppressed by a later overlapping note with no expression', () => {
        midiStore.set({
            notesByClipId: {
                clip1: [
                    {
                        ...note('a', 60, 0, 1),
                        pressure: 10,
                        expression: { pressure: [{ offsetBeats: 0.99, value: 20 }] },
                    },
                    note('b', 60, 0.98, 1),
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        joinNotes('clip1', ['a', 'b'], 0.25);
        const joined = midiStore.value?.notesByClipId.clip1?.[0];
        expect(joined?.duration).toBe(1.98);
        expect(joined?.pressure).toBe(10);
        expect(joined?.expression?.pressure).toEqual([{ offsetBeats: 0.98, value: 0 }]);
    });

    it.each([
        ['gap', 1.02, 2.02],
        ['overlap', 0.98, 1.98],
    ])('keeps sorted interior expression across a tolerated %s', (_case, secondStart, endBeat) => {
        midiStore.set({
            notesByClipId: {
                clip1: [
                    {
                        ...note('a', 60, 0, 1),
                        pressure: 10,
                        expression: { pressure: [{ offsetBeats: 0.5, value: 20 }] },
                    },
                    {
                        ...note('b', 60, secondStart, 1),
                        pressure: 80,
                        expression: { pressure: [{ offsetBeats: 0.5, value: 100 }] },
                    },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        joinNotes('clip1', ['a', 'b'], 0.25);
        const joined = midiStore.value?.notesByClipId.clip1?.[0];
        expect(joined?.duration).toBe(endBeat);
        expect(joined?.expression?.pressure).toEqual([
            { offsetBeats: 0.5, value: 20 },
            { offsetBeats: secondStart, value: 80 },
            { offsetBeats: secondStart + 0.5, value: 100 },
        ]);
        expect(isValidMidiNoteExpression(joined?.expression, joined?.duration ?? 0)).toBe(true);
    });

    it('should not merge non-adjacent notes', () => {
        joinNotes('clip1', ['a', 'c']);
        const notes = midiStore.value?.notesByClipId.clip1;
        expect(notes?.length).toBe(4);
    });

    it('should not merge notes with different pitches', () => {
        joinNotes('clip1', ['a', 'd']);
        const notes = midiStore.value?.notesByClipId.clip1;
        expect(notes?.length).toBe(4);
    });

    it('does not merge simultaneous stacked notes sharing a start beat', () => {
        midiStore.set({
            notesByClipId: {
                clip1: [
                    {
                        ...note('a', 60, 0, 0.1),
                        pressure: 10,
                        expression: { pressure: [{ offsetBeats: 0.05, value: 20 }] },
                    },
                    {
                        ...note('b', 60, 0, 1),
                        pressure: 80,
                        expression: { pressure: [{ offsetBeats: 0.5, value: 100 }] },
                    },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        joinNotes('clip1', ['a', 'b']);
        const notes = midiStore.value?.notesByClipId.clip1;
        expect(notes?.length).toBe(2);
        expect(notes?.find((node) => node.id === 'a')).toMatchObject({
            duration: 0.1,
            pressure: 10,
            expression: { pressure: [{ offsetBeats: 0.05, value: 20 }] },
        });
        expect(notes?.find((node) => node.id === 'b')).toMatchObject({
            duration: 1,
            pressure: 80,
            expression: { pressure: [{ offsetBeats: 0.5, value: 100 }] },
        });
    });

    it('should merge multiple adjacent notes into one', () => {
        midiStore.set({
            notesByClipId: {
                clip1: [note('a', 60, 0, 1), note('b', 60, 1, 1), note('c', 60, 2, 1)],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        joinNotes('clip1', ['a', 'b', 'c']);
        const notes = midiStore.value?.notesByClipId.clip1;
        expect(notes?.length).toBe(1);
        expect(notes?.[0]?.duration).toBe(3);
    });

    it('should still merge notes left with sub-grid jitter after humanize/quantize', () => {
        // After humanize or quantize(strength<1) the end of 'a' no longer lands exactly
        // on the start of 'b'; a residual gap of 0.02 beats far exceeds the old 0.001
        // tolerance yet is musically adjacent on a 1/4 grid (tolerance = gridSize/8).
        midiStore.set({
            notesByClipId: {
                clip1: [note('a', 60, 0, 0.98), note('b', 60, 1, 1)], // 0.02-beat gap
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        joinNotes('clip1', ['a', 'b'], 0.25); // 1/4 grid -> tolerance 0.03125
        const notes = midiStore.value?.notesByClipId.clip1;
        expect(notes?.length).toBe(1);
        // Merged note spans from a.start (0) to b.end (1 + 1 = 2).
        expect(notes?.[0]?.duration).toBe(2);
    });

    it('should not merge across a gap larger than the grid tolerance', () => {
        midiStore.set({
            notesByClipId: {
                clip1: [note('a', 60, 0, 0.5), note('b', 60, 1, 1)], // 0.5-beat gap
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        joinNotes('clip1', ['a', 'b'], 0.25); // tolerance 0.03125 << 0.5 gap
        const notes = midiStore.value?.notesByClipId.clip1;
        expect(notes?.length).toBe(2);
    });

    it('keeps the clip pitch bend in force at an unbent later note onset when joining notes (#9079)', () => {
        midiStore.set({
            notesByClipId: {
                clip1: [{ ...note('a', 60, 0, 1), pitchBend: 2048 }, note('b', 60, 1, 1)],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                clip1: [{ id: 'pb1', beat: 0, value: 4096, channel: 0 }],
            },
        });
        joinNotes('clip1', ['a', 'b']);
        const joined = midiStore.value?.notesByClipId.clip1?.[0];
        expect(joined?.pitchBend).toBe(2048);
        expect(joined?.pitchBendRangeSemitones).toBe(48);
        expect(joined?.expression?.pitchBend).toEqual([{ offsetBeats: 1, value: (4096 * 2) / 48 }]);
        expect(isValidMidiNoteExpression(joined?.expression, joined?.duration ?? 0)).toBe(true);
    });

    it('scales the preserved clip pitch bend using the clip RPN 0 bend range', () => {
        const cc1 = { id: 'cc1', controller: 101, value: 0, beat: 0, channel: 0 };
        const cc2 = { id: 'cc2', controller: 100, value: 0, beat: 0, channel: 0 };
        const cc3 = { id: 'cc3', controller: 6, value: 12, beat: 0, channel: 0 };
        midiStore.set({
            notesByClipId: { clip1: [{ ...note('a', 60, 0, 1), pitchBend: 2048 }, note('b', 60, 1, 1)] },
            ccByClipId: { clip1: [cc1, cc2, cc3] },
            pitchBendByClipId: { clip1: [{ id: 'pb1', beat: 0, value: 4096, channel: 0 }] },
        });
        joinNotes('clip1', ['a', 'b']);
        const joined = midiStore.value?.notesByClipId.clip1?.[0];
        expect(joined?.pitchBendRangeSemitones).toBe(48);
        expect(joined?.expression?.pitchBend).toEqual([{ offsetBeats: 1, value: 1024 }]);
        expect(isValidMidiNoteExpression(joined?.expression, joined?.duration ?? 0)).toBe(true);
    });

    it('widens the joined pitchBendRangeSemitones when a non-zero clip bend uses a wider RPN 0 range', () => {
        const cc1 = { id: 'cc1', controller: 101, value: 0, beat: 0, channel: 0 };
        const cc2 = { id: 'cc2', controller: 100, value: 0, beat: 0, channel: 0 };
        const cc3 = { id: 'cc3', controller: 6, value: 12, beat: 0, channel: 0 };
        const a = { ...note('a', 60, 0, 1), pitchBend: 4096, pitchBendRangeSemitones: 2 };
        const b = { ...note('b', 60, 1, 1), pitchBendRangeSemitones: 2 };
        midiStore.set({
            notesByClipId: { clip1: [a, b] },
            ccByClipId: { clip1: [cc1, cc2, cc3] },
            pitchBendByClipId: { clip1: [{ id: 'pb1', beat: 0, value: 8191, channel: 0 }] },
        });
        joinNotes('clip1', ['a', 'b']);
        const joined = midiStore.value?.notesByClipId.clip1?.[0];
        expect(joined?.pitchBendRangeSemitones).toBe(12);
        expect(joined?.pitchBend).toBe((4096 * 2) / 12);
        expect(joined?.expression?.pitchBend).toEqual([{ offsetBeats: 1, value: 8191 }]);
        expect(isValidMidiNoteExpression(joined?.expression, joined?.duration ?? 0)).toBe(true);
    });

    it('clamps scaled pitch bend against float overshoot at equal fractional RPN 0 range', () => {
        const c1 = { id: 'c1', controller: 101, value: 0, beat: 0, channel: 0 };
        const c2 = { id: 'c2', controller: 100, value: 0, beat: 0, channel: 0 };
        const c3 = { id: 'c3', controller: 6, value: 0, beat: 0, channel: 0 };
        const c4 = { id: 'c4', controller: 38, value: 53, beat: 0, channel: 0 };
        const a = { ...note('a', 60, 0, 1), pitchBend: 2048, pitchBendRangeSemitones: 0.5 };
        const b = { ...note('b', 60, 1, 1), pitchBendRangeSemitones: 0.5 };
        midiStore.set({
            notesByClipId: { clip1: [a, b] },
            ccByClipId: { clip1: [c1, c2, c3, c4] },
            pitchBendByClipId: { clip1: [{ id: 'pb1', beat: 0, value: 8191, channel: 0 }] },
        });
        joinNotes('clip1', ['a', 'b']);
        const joined = midiStore.value?.notesByClipId.clip1?.[0];
        expect(joined?.expression?.pitchBend).toEqual([{ offsetBeats: 1, value: 8191 }]);
        expect(isValidMidiNoteExpression(joined?.expression, joined?.duration ?? 0)).toBe(true);
    });

    it('holds the scaled clip pitch bend at onset before a later note curve when its scalar is absent', () => {
        midiStore.set({
            notesByClipId: {
                clip1: [
                    { ...note('a', 60, 0, 1), pitchBend: 2048 },
                    {
                        ...note('b', 60, 1, 1),
                        expression: { pitchBend: [{ offsetBeats: 0.5, value: 1024 }] },
                    },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                clip1: [{ id: 'pb1', beat: 0, value: 4096, channel: 0 }],
            },
        });
        joinNotes('clip1', ['a', 'b']);
        const joined = midiStore.value?.notesByClipId.clip1?.[0];
        expect(joined?.expression?.pitchBend).toEqual([
            { offsetBeats: 1, value: (4096 * 2) / 48 },
            { offsetBeats: 1.5, value: 1024 },
        ]);
        expect(isValidMidiNoteExpression(joined?.expression, joined?.duration ?? 0)).toBe(true);
    });

    it('keeps leading unbent notes native while preserving clip bend after a bent middle note', () => {
        midiStore.set({
            notesByClipId: {
                clip1: [note('a', 60, 0, 1), { ...note('b', 60, 1, 1), pitchBend: 2048 }, note('c', 60, 2, 1)],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                clip1: [{ id: 'pb1', beat: 0, value: 4096, channel: 0 }],
            },
        });
        joinNotes('clip1', ['a', 'b', 'c']);
        const joined = midiStore.value?.notesByClipId.clip1?.[0];
        expect(joined?.pitchBend).toBeUndefined();
        expect(joined?.expression?.pitchBend).toEqual([
            { offsetBeats: 1, value: 2048 },
            { offsetBeats: 2, value: (4096 * 2) / 48 },
        ]);
        expect(isValidMidiNoteExpression(joined?.expression, joined?.duration ?? 0)).toBe(true);
    });

    it('omits onset pitch bend events for leading unbent notes before the first bent note', () => {
        midiStore.set({
            notesByClipId: {
                clip1: [note('a', 60, 0, 1), note('b', 60, 1, 1), { ...note('c', 60, 2, 1), pitchBend: 2048 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                clip1: [{ id: 'pb1', beat: 0, value: 4096, channel: 0 }],
            },
        });
        joinNotes('clip1', ['a', 'b', 'c']);
        const joined = midiStore.value?.notesByClipId.clip1?.[0];
        expect(joined?.pitchBend).toBeUndefined();
        expect(joined?.expression?.pitchBend).toEqual([{ offsetBeats: 2, value: 2048 }]);
        expect(isValidMidiNoteExpression(joined?.expression, joined?.duration ?? 0)).toBe(true);
    });

    it('does not add pitchBend fields or expression when joining plain unbent notes with a clip bend present', () => {
        midiStore.set({
            notesByClipId: {
                clip1: [note('a', 60, 0, 1), note('b', 60, 1, 1)],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                clip1: [{ id: 'pb1', beat: 0, value: 4096, channel: 0 }],
            },
        });
        joinNotes('clip1', ['a', 'b']);
        const joined = midiStore.value?.notesByClipId.clip1?.[0];
        expect(joined?.pitchBend).toBeUndefined();
        expect(joined?.pitchBendRangeSemitones).toBeUndefined();
        expect(joined?.expression).toBeUndefined();
    });

    it('respects channelScoped reach, same-beat ordering, SAME_BEAT_TOLERANCE, and ignores future clip bends', () => {
        midiStore.set({
            notesByClipId: {
                clip1: [
                    { ...note('a', 60, 0, 1), channel: 2, pitchBend: 2048 },
                    { ...note('b', 60, 1, 1), channel: 2 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                clip1: [
                    { id: 'pb-other-ch', beat: 0, value: 4096, channel: 1, channelScoped: true },
                    { id: 'pb-future', beat: 1.5, value: 8191, channel: 2 },
                ],
            },
        });
        joinNotes('clip1', ['a', 'b']);
        expect(midiStore.value?.notesByClipId.clip1?.[0]?.expression?.pitchBend).toEqual([
            { offsetBeats: 1, value: 0 },
        ]);

        midiStore.set({
            notesByClipId: {
                clip1: [
                    { ...note('a', 60, 0, 1), channel: 2, pitchBend: 2048 },
                    { ...note('b', 60, 1, 1), channel: 2 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                clip1: [
                    { id: 'pb-first', beat: 1, value: 1200, channel: 2, channelScoped: true },
                    { id: 'pb-last', beat: 1 + SAME_BEAT_TOLERANCE / 2, value: 3600, channel: 2, channelScoped: true },
                    {
                        id: 'pb-other-ch',
                        beat: 1 + SAME_BEAT_TOLERANCE / 2,
                        value: -4096,
                        channel: 1,
                        channelScoped: true,
                    },
                    { id: 'pb-too-late', beat: 1 + SAME_BEAT_TOLERANCE * 2, value: 8191, channel: 2 },
                ],
            },
        });
        joinNotes('clip1', ['a', 'b']);
        expect(midiStore.value?.notesByClipId.clip1?.[0]?.expression?.pitchBend).toEqual([
            { offsetBeats: 1, value: (3600 * 2) / 48 },
        ]);
    });

    it('restores original notes and leaves clip pitch bends untouched on undo', () => {
        const beforeNotes = [{ ...note('a', 60, 0, 1), pitchBend: 2048 }, note('b', 60, 1, 1)];
        const clipBends = [{ id: 'pb1', beat: 0, value: 4096, channel: 0 }];
        midiStore.set({
            notesByClipId: { clip1: structuredClone(beforeNotes) },
            ccByClipId: {},
            pitchBendByClipId: { clip1: structuredClone(clipBends) },
        });
        joinNotes('clip1', ['a', 'b']);
        const afterNotes = structuredClone(midiStore.value?.notesByClipId.clip1 ?? []);
        expect(afterNotes).toHaveLength(1);
        expect(midiStore.value?.pitchBendByClipId.clip1).toEqual(clipBends);

        restoreMidiNoteMembershipIfUnchanged([{ clipId: 'clip1', expected: afterNotes, replacement: beforeNotes }]);
        const restored = midiStore.value?.notesByClipId.clip1 ?? [];
        expect(restored).toEqual(beforeNotes);
        expect(restored[1]).not.toHaveProperty('pitchBend');
        expect(restored[1]).not.toHaveProperty('pitchBendRangeSemitones');
        expect(restored[1]).not.toHaveProperty('expression');
        expect(midiStore.value?.pitchBendByClipId.clip1).toEqual(clipBends);
    });
});
