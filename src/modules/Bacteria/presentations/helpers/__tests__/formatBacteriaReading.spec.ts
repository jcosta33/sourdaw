import { describe, expect, it } from 'vitest';

import { type BacteriaReading } from '../bacteriaBandKnobs';
import { formatBacteriaReading, formatSpokenBacteriaReading } from '../formatBacteriaReading';

describe('formatBacteriaReading', () => {
    it.each<[number, BacteriaReading, string]>([
        [0.3, 'share', '30%'],
        [-0.5, 'signed-share', '−50%'],
        [0, 'signed-share', '0%'],
        [800, 'hertz', '800 Hz'],
        [1200, 'hertz', '1.2 kHz'],
        [1.5, 'hertz', '1.50 Hz'],
        [12, 'signed-hertz', '+12 Hz'],
        [0, 'signed-hertz', '0 Hz'],
        [5, 'milliseconds', '5 ms'],
        [1200, 'milliseconds', '1.2 s'],
        [30, 'per-second', '30 /s'],
        [2, 'semitones', '+2.0 st'],
        [8, 'divider', '8×'],
        [16, 'plain', '16'],
        [999.6, 'hertz', '1.0 kHz'],
        [999.6, 'milliseconds', '1 s'],
        [9.996, 'hertz', '10 Hz'],
        [9960, 'hertz', '9.96 kHz'],
        [10_000, 'hertz', '10 kHz'],
        [12_000, 'hertz', '12 kHz'],
        [20_000, 'hertz', '20 kHz'],
        [-1000, 'signed-hertz', '−1.0 kHz'],
    ])('prints %s as %s', (value, reading, printed) => {
        expect(formatBacteriaReading(value, reading)).toBe(printed);
    });

    it.each<[number, BacteriaReading, number, string]>([
        [0.505, 'share', 0.01, '50.5%'],
        [1204, 'hertz', 1, '1.204 kHz'],
        [-12.3, 'signed-hertz', 0.1, '−12.3 Hz'],
        [12.5, 'milliseconds', 0.1, '12.5 ms'],
        [63, 'percent', 1, '63%'],
    ])('says %s as %s without hiding a step of %s', (value, reading, step, spoken) => {
        expect(formatSpokenBacteriaReading(value, reading, step)).toBe(spoken);
    });
});
