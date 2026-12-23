import { describe, expect, it } from 'vitest';

import { fitChordLabel } from '../chordLabel';

const sixPxEach = (text: string): number => text.length * 6;

const fMinor = { fullName: 'Fminor', rootName: 'F', quality: 'minor' } as const;

describe('fitChordLabel', () => {
    it('shows the full name where it fits', () => {
        expect(fitChordLabel(fMinor, 36, sixPxEach)).toBe('Fminor');
    });

    it('shows the short symbol where only that fits', () => {
        expect(fitChordLabel(fMinor, 35, sixPxEach)).toBe('Fm');
        expect(fitChordLabel(fMinor, 12, sixPxEach)).toBe('Fm');
    });

    it('shows the root where neither fits', () => {
        expect(fitChordLabel(fMinor, 11, sixPxEach)).toBe('F');
    });

    it.each([
        ['dim', 'F°'],
        ['dim7', 'F°7'],
        ['aug', 'F+'],
        ['aug7', 'F+7'],
        ['sus2', 'Fsus'],
        ['sus4', 'Fsus'],
    ] as const)('marks a narrow %s chord as %s', (quality, label) => {
        const chord = { fullName: `F${quality}`, rootName: 'F', quality };

        expect(fitChordLabel(chord, label.length * 6, sixPxEach)).toBe(label);
    });

    it('goes from the full name to the root for a quality with no shorter symbol', () => {
        const fMajorSeventh = { fullName: 'Fmaj7', rootName: 'F', quality: 'maj7' } as const;

        expect(fitChordLabel(fMajorSeventh, 29, sixPxEach)).toBe('F');
    });
});
