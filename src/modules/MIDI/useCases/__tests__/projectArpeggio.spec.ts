import { describe, it, expect } from 'vitest';

import { type MidiNote } from '../../models/MidiNote';
import { projectArpeggio } from '../projectArpeggio';

function chordNote(pitch: number, duration = 4, velocity = 100): MidiNote {
    return { id: `source-${String(pitch)}`, pitch, startBeat: 0, duration, velocity };
}

function pitchesOf(notes: readonly MidiNote[]): number[] {
    return notes.map((note) => note.pitch);
}

const TRIAD = [chordNote(64), chordNote(60), chordNote(67)];

describe('projectArpeggio', () => {
    it('creates an "up" pattern for a single chord', () => {
        // Rate 8 -> step size 0.5. 4 beats / 0.5 = 8 notes.
        const notes = projectArpeggio({ notes: TRIAD, pattern: 'up', rate: 8, octaves: 1, gatePercent: 100 });

        expect(pitchesOf(notes)).toEqual([60, 64, 67, 60, 64, 67, 60, 64]);
        expect(notes.slice(0, 2).map((note) => note.startBeat)).toEqual([0, 0.5]);
    });

    it.each([
        ['down', [67, 64, 60, 67, 64, 60]],
        ['updown', [60, 64, 67, 64, 60, 64]],
        ['downup', [67, 64, 60, 64, 67, 64]],
    ] as const)('orders the pitches "%s"', (pattern, expected) => {
        const notes = projectArpeggio({ notes: TRIAD, pattern, rate: 8, octaves: 1, gatePercent: 100 });

        expect(pitchesOf(notes).slice(0, 6)).toEqual(expected);
    });

    it('takes the gate as a share of the step and the velocity from the first note', () => {
        const notes = projectArpeggio({
            notes: [chordNote(64, 1, 54), chordNote(60, 1, 100)],
            pattern: 'up',
            rate: 8,
            octaves: 1,
            gatePercent: 50,
        });

        expect(notes.map(({ id: _id, ...note }) => note)).toEqual([
            { pitch: 60, startBeat: 0, duration: 0.25, velocity: 54 },
            { pitch: 64, startBeat: 0.5, duration: 0.25, velocity: 54 },
        ]);
    });

    it('expands octaves up to the top MIDI pitch', () => {
        const settings = { pattern: 'up', rate: 4, octaves: 2, gatePercent: 80 } as const;

        expect(pitchesOf(projectArpeggio({ notes: [chordNote(60, 1)], ...settings }))).toEqual([60]);
        expect(pitchesOf(projectArpeggio({ notes: [chordNote(60, 2)], ...settings }))).toEqual([60, 72]);
        expect(pitchesOf(projectArpeggio({ notes: [chordNote(120, 2)], ...settings }))).toEqual([120, 120]);
    });

    it('has nothing to arpeggiate without notes', () => {
        expect(projectArpeggio({ notes: [], pattern: 'up', rate: 16, octaves: 1, gatePercent: 80 })).toEqual([]);
    });

    it('mints globally unique note ids', () => {
        const input = { notes: TRIAD, pattern: 'up', rate: 8, octaves: 1, gatePercent: 100 } as const;
        const first = projectArpeggio(input).map((note) => note.id);
        const second = projectArpeggio(input).map((note) => note.id);

        expect(new Set([...first, ...second]).size).toBe(first.length + second.length);
        expect(first.every((id) => id.startsWith('arp-'))).toBe(true);
    });

    it('produces a deterministic random shuffle for a given seed', () => {
        const chord = [60, 62, 64, 65, 67].map((pitch) => chordNote(pitch));
        const input = { notes: chord, pattern: 'random', rate: 16, octaves: 1, gatePercent: 100, seed: 12345 } as const;

        const shuffled = pitchesOf(projectArpeggio(input));

        expect(shuffled).toEqual(pitchesOf(projectArpeggio(input)));
        expect(shuffled.slice(0, 5)).not.toEqual([60, 62, 64, 65, 67]);
    });
});
