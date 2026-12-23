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

    it('goes from the full name to the root for a quality with no shorter symbol', () => {
        const fDim = { fullName: 'Fdim', rootName: 'F', quality: 'dim' } as const;

        expect(fitChordLabel(fDim, 23, sixPxEach)).toBe('F');
    });
});
