import { describe, expect, it } from 'vitest';

import { type MidiNote } from '../../models/MidiNote';
import { mapMidiVelocitiesByCurve } from '../mapMidiVelocitiesByCurve';

function note(id: string, velocity: number): MidiNote {
    return { id, pitch: 60, startBeat: 0, duration: 1, velocity };
}

describe('mapMidiVelocitiesByCurve', () => {
    it('keeps the expand curve inside maxVelocity and lands the loudest note on it', () => {
        const result = mapMidiVelocitiesByCurve({
            notes: [note('soft', 20), note('loud', 100)],
            curve: 'expand',
            minVelocity: 1,
            maxVelocity: 100,
        });

        expect(result.map((n) => n.velocity)).toEqual([1, 100]);
    });

    it('keeps every curve inside minVelocity..maxVelocity', () => {
        const curves = ['linear', 'exponential', 'logarithmic', 's-curve', 'compress', 'expand'];
        const notes = [note('a', 20), note('b', 60), note('c', 80), note('d', 100)];

        for (const curve of curves) {
            const velocities = mapMidiVelocitiesByCurve({ notes, curve, minVelocity: 30, maxVelocity: 100 }).map(
                (n) => n.velocity
            );
            expect(Math.max(...velocities), curve).toBeLessThanOrEqual(100);
            expect(Math.min(...velocities), curve).toBeGreaterThanOrEqual(30);
        }
    });

    it.each([
        { curve: 'linear', expectedVelocity: 60 },
        { curve: 'exponential', expectedVelocity: 40 },
        { curve: 'logarithmic', expectedVelocity: 77 },
        { curve: 's-curve', expectedVelocity: 60 },
        { curve: 'compress', expectedVelocity: 60 },
        { curve: 'expand', expectedVelocity: 60 },
    ])('maps a flat velocity span through the $curve curve at normalized 0.5', ({ curve, expectedVelocity }) => {
        const singleNote = mapMidiVelocitiesByCurve({
            notes: [note('single', 100)],
            curve,
            minVelocity: 20,
            maxVelocity: 100,
        });
        const multipleNotes = mapMidiVelocitiesByCurve({
            notes: [note('first', 100), note('second', 100), note('third', 100)],
            curve,
            minVelocity: 20,
            maxVelocity: 100,
        });

        expect(singleNote.map((n) => n.velocity)).toEqual([expectedVelocity]);
        expect(multipleNotes.map((n) => n.velocity)).toEqual([expectedVelocity, expectedVelocity, expectedVelocity]);
    });

    it.each([
        { curve: 'linear', expectedVelocities: [21, 41, 61, 81, 101] },
        { curve: 'exponential', expectedVelocities: [21, 26, 41, 66, 101] },
        { curve: 'logarithmic', expectedVelocities: [21, 61, 78, 90, 101] },
        { curve: 's-curve', expectedVelocities: [21, 31, 61, 91, 101] },
        { curve: 'compress', expectedVelocities: [45, 53, 61, 69, 77] },
        { curve: 'expand', expectedVelocities: [21, 33, 61, 89, 101] },
    ])('maps a 5-note velocity span through the $curve curve', ({ curve, expectedVelocities }) => {
        const result = mapMidiVelocitiesByCurve({
            notes: [note('n0', 20), note('n1', 40), note('n2', 60), note('n3', 80), note('n4', 100)],
            curve,
            minVelocity: 21,
            maxVelocity: 101,
        });

        expect(result.map((n) => n.velocity)).toEqual(expectedVelocities);
    });

    it('maps an unknown curve name as linear', () => {
        const notes = [note('a', 20), note('b', 60), note('c', 100)];
        const linear = mapMidiVelocitiesByCurve({ notes, curve: 'linear', minVelocity: 10, maxVelocity: 110 });

        const unknown = mapMidiVelocitiesByCurve({ notes, curve: 'not-a-curve', minVelocity: 10, maxVelocity: 110 });

        expect(unknown.map((n) => n.velocity)).toEqual([10, 60, 110]);
        expect(unknown).toEqual(linear);
    });

    it('keeps the expand curve continuous across the midpoint and below maxVelocity before the top note', () => {
        const result = mapMidiVelocitiesByCurve({
            notes: [note('a', 1), note('b', 63), note('c', 64), note('d', 100), note('e', 127)],
            curve: 'expand',
            minVelocity: 1,
            maxVelocity: 127,
        });

        expect(result.map((n) => n.velocity)).toEqual([1, 56, 64, 112, 127]);
    });

    it('reaches the span endpoints only at the ends for the expand curve across 1..127', () => {
        const notes = Array.from({ length: 127 }, (_, index) => note(`n-${index + 1}`, index + 1));

        const velocities = mapMidiVelocitiesByCurve({
            notes,
            curve: 'expand',
            minVelocity: 1,
            maxVelocity: 127,
        }).map((n) => n.velocity);

        expect(velocities[0]).toBe(1);
        expect(velocities[1]).toBe(2);
        expect(velocities[125]).toBe(126);
        expect(velocities[126]).toBe(127);
    });

    it('keeps the expand curve monotone and symmetric around the midpoint across 1..127', () => {
        const notes = Array.from({ length: 127 }, (_, index) => note(`n-${index + 1}`, index + 1));

        const velocities = mapMidiVelocitiesByCurve({
            notes,
            curve: 'expand',
            minVelocity: 1,
            maxVelocity: 127,
        }).map((n) => n.velocity);

        expect(velocities).toHaveLength(127);
        for (let i = 0; i < velocities.length - 1; i += 1) {
            const current = velocities.at(i);
            const next = velocities.at(i + 1);
            if (current === undefined || next === undefined) {
                throw new Error(`Expected velocities at indices ${i} and ${i + 1}`);
            }
            expect(current, `velocity ${i + 1} <= ${i + 2}`).toBeLessThanOrEqual(next);
        }
        for (let i = 0; i < velocities.length; i += 1) {
            const low = velocities.at(i);
            const high = velocities.at(126 - i);
            if (low === undefined || high === undefined) {
                throw new Error(`Expected velocities at indices ${i} and ${126 - i}`);
            }
            expect(low + high, `symmetry at ${i + 1}`).toBe(128);
        }
    });
});
