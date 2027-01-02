import { describe, expect, it } from 'vitest';

import { projectMidiNoteMenuTransform } from '../projectMidiNoteMenuTransform';

describe('projectMidiNoteMenuTransform', () => {
    it('re-cuts performed expression when quantizing length without changing the source row', () => {
        const original = {
            id: 'recorded',
            pitch: 60,
            startBeat: 0.5,
            duration: 1.2,
            velocity: 90,
            pressure: 12,
            recordingPassIndex: 2,
            expression: { pressure: [{ offsetBeats: 1.1, value: 80 }] },
        };
        const result = projectMidiNoteMenuTransform([original], { kind: 'quantize-length', gridSize: 1 });
        expect(result[0]).toEqual(expect.objectContaining({ duration: 1, recordingPassIndex: 2, pressure: 12 }));
        expect(result[0]).not.toHaveProperty('expression');
        expect(original.expression.pressure).toEqual([{ offsetBeats: 1.1, value: 80 }]);
    });

    it('strums a chord before the given end without changing duration or expression', () => {
        const chord = [60, 64].map((pitch) => ({
            id: 'recorded',
            pitch,
            startBeat: 3.98,
            duration: 1.2,
            velocity: 90,
            expression: { pressure: [{ offsetBeats: 1.1, value: 80 }] },
        }));

        const result = projectMidiNoteMenuTransform(chord, {
            kind: 'strum',
            direction: 'up',
            amount: 0.04,
            soundingEndBeats: [4, 4],
        });

        expect(result[0]).toEqual(chord[0]);
        expect(result[1]?.startBeat).toBeCloseTo(3.99, 9);
        expect(result[1]).toEqual({ ...chord[1], startBeat: result[1]?.startBeat });
    });

    it('humanizes selected take rows without clamping source-relative negative starts', () => {
        const notes = [
            { id: 'low', pitch: 60, startBeat: -2, duration: 1, velocity: 80 },
            { id: 'high', pitch: 72, startBeat: -1, duration: 1, velocity: 80 },
        ];
        const result = projectMidiNoteMenuTransform(notes, {
            kind: 'humanize',
            timingAmount: 1,
            velocityAmount: 1,
            seed: 17,
            selected: true,
        });
        expect(result[0]!.startBeat).toBeLessThan(0);
        expect(result[1]!.startBeat).toBeLessThan(0);
        expect(result[0]!.velocity).toBeLessThan(result[1]!.velocity);
        expect(notes[0]!.startBeat).toBe(-2);
    });

    it('tapers a flat selected line by onset without changing row order', () => {
        const notes = [
            { id: 'late', pitch: 60, startBeat: 2, duration: 1, velocity: 80 },
            { id: 'early', pitch: 60, startBeat: 0, duration: 1, velocity: 80 },
        ];
        const result = projectMidiNoteMenuTransform(notes, {
            kind: 'humanize',
            timingAmount: 0,
            velocityAmount: 1,
            seed: 17,
            selected: true,
        });
        expect(result.map((note) => note.id)).toEqual(['late', 'early']);
        expect(result[0]!.velocity).toBeLessThan(result[1]!.velocity);
    });

    it('quantizes notes against the provided gridOriginBeat', () => {
        const notes = [{ id: 'late', pitch: 60, startBeat: 0.65, duration: 1, velocity: 80 }];
        const result = projectMidiNoteMenuTransform(notes, {
            kind: 'quantize',
            gridSize: 0.25,
            gridOriginBeat: 5.37,
        });
        expect(result[0]!.startBeat).toBeCloseTo(0.63, 10);
    });
});
