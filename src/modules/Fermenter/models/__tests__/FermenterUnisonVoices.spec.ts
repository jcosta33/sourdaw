import { describe, expect, it } from 'vitest';

import { effectiveUnisonVoices } from '../FermenterUnisonVoices';

describe('effectiveUnisonVoices', () => {
    it.each([
        [1, 1],
        [6, 6],
        [3.655078125, 3],
        // Single precision rounds this up to 4 before the engine truncates it.
        [3.99999999, 4],
        [0.5, 1],
        [-2, 1],
        [16.9, 16],
        [40, 16],
        [Number.NaN, 1],
        [Number.POSITIVE_INFINITY, 16],
    ])('reads a stored %s as %s voices', (stored, voices) => {
        expect(effectiveUnisonVoices(stored)).toBe(voices);
    });
});
