import { describe, expect, it } from 'vitest';

import { getRenderedLayerCount, layersMayDiffer } from '../FermenterLayerCount';

describe('layersMayDiffer', () => {
    it.each([
        [1, 0, false],
        [2, 0, true],
        [4, 3, true],
        // A chosen layer that does not play holds settings of its own.
        [1, 2, true],
        // Read as the engine reads them: 1.9 layers is one, and layer 0.9 is the first.
        [1.9, 0.9, false],
    ])('says of %s layers with layer %s chosen: %s', (numLayers, activeLayer, expected) => {
        expect(layersMayDiffer(numLayers, activeLayer)).toBe(expected);
    });
});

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
