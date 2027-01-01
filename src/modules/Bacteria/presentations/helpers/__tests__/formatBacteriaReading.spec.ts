import { describe, expect, it } from 'vitest';

import { type BacteriaReading } from '../bacteriaBandKnobs';
import { formatBacteriaKnobReading } from '../formatBacteriaReading';

describe('formatBacteriaKnobReading', () => {
    it.each<[number, BacteriaReading, number, string]>([
        [0.3, 'share', 0, '30%'],
        [-0.5, 'signed-share', 0, '−50%'],
        [0, 'signed-share', 0, '0%'],
        [800, 'hertz', 0, '800 Hz'],
        [1200, 'hertz', 0, '1.2 kHz'],
        [1.5, 'hertz', 0, '1.50 Hz'],
        [12, 'signed-hertz', 0, '+12 Hz'],
        [0, 'signed-hertz', 0, '0 Hz'],
        [5, 'milliseconds', 0, '5 ms'],
        [1200, 'milliseconds', 0, '1.2 s'],
        [30, 'per-second', 0, '30 /s'],
        [2, 'semitones', 0, '+2.0 st'],
        [8, 'divider', 0, '8×'],
        [16, 'plain', 0, '16'],
        [999.6, 'hertz', 0, '1.0 kHz'],
        [999.6, 'milliseconds', 0, '1 s'],
        [9.996, 'hertz', 0, '10 Hz'],
        [9960, 'hertz', 0, '9.96 kHz'],
        [10_000, 'hertz', 0, '10 kHz'],
        [12_000, 'hertz', 0, '12 kHz'],
        [20_000, 'hertz', 0, '20 kHz'],
        [-1000, 'signed-hertz', 0, '−1.0 kHz'],
    ])('formats %s as %s with fineDecimals %s', (value, reading, fineDecimals, printed) => {
        expect(formatBacteriaKnobReading(value, reading, fineDecimals)).toBe(printed);
    });

    it.each<[number, BacteriaReading, number, string]>([
        [0.505, 'share', 3, '50.5%'],
        [1204, 'hertz', 1, '1.204 kHz'],
        [1200.1, 'hertz', 1, '1.2001 kHz'],
        [-12.3, 'signed-hertz', 2, '−12.3 Hz'],
        [12.5, 'milliseconds', 2, '12.5 ms'],
        [63, 'percent', 1, '63%'],
        [63.1, 'percent', 1, '63.1%'],
    ])('shows fine precision for %s (%s) with fineDecimals %s as %s', (value, reading, fineDecimals, expected) => {
        expect(formatBacteriaKnobReading(value, reading, fineDecimals)).toBe(expected);
    });
});
