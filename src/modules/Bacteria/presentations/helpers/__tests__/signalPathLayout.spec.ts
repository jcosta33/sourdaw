import { describe, expect, it } from 'vitest';

import { formatLevel } from '../signalPathLayout';

describe('formatLevel', () => {
    it.each([
        [0, undefined, '0.0 dB'],
        [0, 2, '0.0 dB'],
        [0.05, 2, '+0.05 dB'],
        [-0.05, 2, '−0.05 dB'],
        [-0.001, 2, '0.0 dB'],
        [-100, undefined, '−∞ dB'],
        [-100, 2, '−∞ dB'],
        [-99.96, 2, '−99.96 dB'],
        [-99.96, 1, '−∞ dB'],
    ] as const)('formats %s dB with fineDecimals %s as %s', (level, fineDecimals, expected) => {
        expect(formatLevel(level, fineDecimals)).toBe(expected);
    });
});
