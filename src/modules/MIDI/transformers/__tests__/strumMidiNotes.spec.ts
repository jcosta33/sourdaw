import { describe, expect, it } from 'vitest';

import { strumMidiNotes } from '../strumMidiNotes';

/** A four-bar progression in 4/4, chord onsets given as sixteenth steps, each note half a beat. */
const onsetSteps = [2, 8, 14, 18, 24, 34, 40, 46, 50, 56];
const progression = [
    ...onsetSteps.flatMap((step) => [67, 60, 64].map((pitch) => ({ pitch, startBeat: step / 4 }))),
    ...[72, 60, 67].map((pitch) => ({ pitch, startBeat: 15.5 })),
];

function delaysOf(
    notes: readonly { pitch: number; startBeat: number }[],
    {
        direction = 'up',
        amount = 0.04,
        soundingEndBeats = notes.map(() => 16),
    }: { direction?: 'up' | 'down'; amount?: number; soundingEndBeats?: number[] } = {}
): number[] {
    return strumMidiNotes({ notes, direction, amount, soundingEndBeats });
}

describe('strumMidiNotes', () => {
    it('spreads each chord of a progression from its own onset, low notes first', () => {
        const delays = delaysOf(progression);

        expect(delays).toEqual([...Array.from({ length: 10 }, () => [0.08, 0, 0.04]).flat(), 0.08, 0, 0.04]);
    });

    it('spreads each chord high notes first for a down strum', () => {
        const delays = delaysOf(progression, { direction: 'down' });

        expect(delays).toEqual([...Array.from({ length: 10 }, () => [0, 0.08, 0.04]).flat(), 0, 0.08, 0.04]);
    });

    it('shrinks only the chord that would reach the end, keeping its order', () => {
        const delays = delaysOf(
            [
                { pitch: 60, startBeat: 1 },
                { pitch: 64, startBeat: 1 },
                { pitch: 60, startBeat: 15.97 },
                { pitch: 64, startBeat: 15.97 },
                { pitch: 67, startBeat: 15.97 },
            ],
            { amount: 0.04 }
        );

        expect(delays.slice(0, 3)).toEqual([0, 0.04, 0]);
        expect(delays[3]).toBeCloseTo(0.01, 9);
        expect(delays[4]).toBeCloseTo(0.02, 9);
    });

    it('spreads a chord past the end at the full amount', () => {
        const delays = delaysOf(
            [
                { pitch: 60, startBeat: 16 },
                { pitch: 64, startBeat: 16 },
            ],
            { amount: 0.04, soundingEndBeats: [Infinity, Infinity] }
        );

        expect(delays).toEqual([0, 0.04]);
    });

    it('sizes a chord that straddles the end by each note’s own end', () => {
        const delays = delaysOf(
            [
                { pitch: 60, startBeat: 15.98 },
                { pitch: 64, startBeat: 15.98 },
                { pitch: 67, startBeat: 16.01 },
            ],
            { soundingEndBeats: [16, 16, Infinity] }
        );

        expect(delays[0]).toBe(0);
        expect(delays[1]).toBeCloseTo(0.01, 9);
        expect(delays[2]).toBeCloseTo(0.02, 9);
    });

    it('leaves a sixty-fourth run as separate notes', () => {
        const run = [0, 1, 2, 3].map((index) => ({ pitch: 70 - index, startBeat: index * 0.0625 }));

        expect(delaysOf(run)).toEqual([0, 0, 0, 0]);
    });

    it('treats a loosely played chord as one chord, each note delayed from its own start', () => {
        const delays = delaysOf([
            { pitch: 67, startBeat: 2.05 },
            { pitch: 60, startBeat: 1.98 },
            { pitch: 64, startBeat: 2 },
        ]);

        expect(delays).toEqual([0.08, 0, 0.04]);
    });

    it('does not move single notes', () => {
        expect(
            delaysOf([
                { pitch: 60, startBeat: 1 },
                { pitch: 64, startBeat: 2 },
            ])
        ).toEqual([0, 0]);
    });
});
