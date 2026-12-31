import { describe, it, expect } from 'vitest';

import { styleFromAlgorithm } from '../styleFromAlgorithm';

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
