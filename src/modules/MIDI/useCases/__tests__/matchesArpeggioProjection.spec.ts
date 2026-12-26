import { describe, it, expect } from 'vitest';

import { type MidiNote } from '../../models/MidiNote';
import { matchesArpeggioProjection } from '../matchesArpeggioProjection';
import { projectArpeggio } from '../projectArpeggio';

function chordNote(pitch: number, duration = 4, velocity = 100): MidiNote {
    return { id: `source-${String(pitch)}`, pitch, startBeat: 0, duration, velocity };
}

const TRIAD = [chordNote(64), chordNote(60), chordNote(67)];

describe('matchesArpeggioProjection', () => {
    const settings = { pattern: 'random', rate: 8, octaves: 1, gatePercent: 100 } as const;

    function resultWith(pitches: readonly number[], source: readonly MidiNote[]): MidiNote[] {
        return projectArpeggio({ notes: source, ...settings, pattern: 'up' }).map((note, index) => ({
            ...note,
            pitch: pitches[index] ?? note.pitch,
        }));
    }

    function matches(pitches: readonly number[], source: readonly MidiNote[]): boolean {
        return matchesArpeggioProjection({ notes: source, result: resultWith(pitches, source), ...settings });
    }

    it('accepts any shuffle of the expanded pitches that later steps repeat', () => {
        expect(matches([67, 60, 64, 67, 60, 64, 67, 60], TRIAD)).toBe(true);
    });

    it('refuses a first cycle that misses a pitch and a later step that breaks the cycle', () => {
        expect(matches([67, 60, 60, 67, 60, 60, 67, 60], TRIAD)).toBe(false);
        expect(matches([67, 60, 64, 67, 60, 64, 60, 67], TRIAD)).toBe(false);
    });

    it('accepts a draw from the expanded pitches when the clip is shorter than one cycle', () => {
        const short = [chordNote(60, 1), chordNote(64, 1), chordNote(67, 1)];

        expect(matches([67, 60], short)).toBe(true);
        expect(matches([67, 67], short)).toBe(false);
        expect(matches([67, 61], short)).toBe(false);
    });

    it('counts a pitch two octaves share as often as the expansion holds it', () => {
        const octaveDouble = [chordNote(60, 2), chordNote(72, 2)];
        const notes = projectArpeggio({ notes: octaveDouble, ...settings, octaves: 2, seed: 7 });

        expect(matchesArpeggioProjection({ notes: octaveDouble, result: notes, ...settings, octaves: 2 })).toBe(true);
    });

    it('refuses a result whose note fields differ from the settings', () => {
        const result = projectArpeggio({ notes: TRIAD, ...settings, pattern: 'up' });
        const check = (changed: readonly MidiNote[]): boolean =>
            matchesArpeggioProjection({ notes: TRIAD, result: changed, ...settings, pattern: 'up' });

        expect(check(result)).toBe(true);
        expect(check(result.slice(1))).toBe(false);
        expect(check(result.map((note) => ({ ...note, velocity: 1 })))).toBe(false);
        expect(check(result.map((note) => ({ ...note, channel: 3 })))).toBe(false);
    });
});
