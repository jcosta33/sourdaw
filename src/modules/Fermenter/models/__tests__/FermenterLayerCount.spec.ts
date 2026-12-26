import { describe, expect, it } from 'vitest';

import { getRenderedLayerCount } from '../FermenterLayerCount';

describe('getRenderedLayerCount', () => {
    it.each([
        [1, 1],
        [3, 3],
        [2.9, 2],
        // Single precision rounds this up to 4 before the engine truncates it.
        [3.99999999, 4],
        [0, 1],
        [12, 4],
        [Number.NaN, 1],
        [Number.POSITIVE_INFINITY, 4],
    ])('reads a stored %s as %s layers', (stored, layers) => {
        expect(getRenderedLayerCount(stored)).toBe(layers);
    });
});
