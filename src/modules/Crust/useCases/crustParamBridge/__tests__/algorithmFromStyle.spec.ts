import { describe, it, expect } from 'vitest';

import { algorithmFromStyle, styleFromAlgorithm } from '../algorithmFromStyle';

describe('algorithmFromStyle', () => {
    // Same three pairs as the DSP's `Algorithm::from_style_index`.
    it.each([
        ['transparent', 'transparent'],
        ['punchy', 'punchy'],
        ['loud', 'wall'],
    ] as const)('should map style %s to algorithm %s', (style, algorithm) => {
        expect(algorithmFromStyle(style)).toBe(algorithm);
    });

    it('should return null for an unknown style', () => {
        expect(algorithmFromStyle('brutal')).toBeNull();
    });
});

describe('styleFromAlgorithm', () => {
    it.each([
        ['transparent', 'transparent'],
        ['punchy', 'punchy'],
        ['wall', 'loud'],
        ['dynamic', null],
        ['allround', null],
        ['aggressive', null],
        ['bus', null],
        ['safe', null],
    ] as const)('should give algorithm %s the style %s', (algorithm, style) => {
        expect(styleFromAlgorithm(algorithm)).toBe(style);
    });
});
