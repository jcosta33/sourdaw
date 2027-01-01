import { describe, expect, it } from 'vitest';

import { sampleKeyLabel } from '../SampleKeyLabel';

describe('sampleKeyLabel', () => {
    it.each([
        ['C#', 'D♭', 'D flat major'],
        ['D#', 'E♭', 'E flat major'],
        ['F#', 'F♯', 'F sharp major'],
        ['G#', 'A♭', 'A flat major'],
        ['A#', 'B♭', 'B flat major'],
    ])('writes the stored major key %s as %s, spoken %s', (stored, symbol, spoken) => {
        expect(sampleKeyLabel(stored)).toEqual({ symbol, spoken });
    });

    it.each([
        ['C#m', 'C♯m', 'C sharp minor'],
        ['D#m', 'E♭m', 'E flat minor'],
        ['F#m', 'F♯m', 'F sharp minor'],
        ['G#m', 'G♯m', 'G sharp minor'],
        ['A#m', 'B♭m', 'B flat minor'],
    ])('writes the stored minor key %s as %s, spoken %s', (stored, symbol, spoken) => {
        expect(sampleKeyLabel(stored)).toEqual({ symbol, spoken });
    });

    it('writes the naturals without a sign', () => {
        expect(sampleKeyLabel('Fm')).toEqual({ symbol: 'Fm', spoken: 'F minor' });
        expect(sampleKeyLabel('C')).toEqual({ symbol: 'C', spoken: 'C major' });
    });

    it('shows a stored name that is not a key as stored', () => {
        expect(sampleKeyLabel('H')).toEqual({ symbol: 'H', spoken: 'H' });
    });
});
