import { describe, expect, it } from 'vitest';

import { formatLoweredAmount } from '../formatLoweredAmount';

const gainFor = (decibels: number): number => 10 ** (-decibels / 20);

describe('formatLoweredAmount', () => {
    it.each([
        { gain: gainFor(4.8), amount: '4.8 dB' },
        { gain: 0.5, amount: '6.0 dB' },
        { gain: 0.999999, amount: 'less than 0.1 dB' },
        { gain: gainFor(0.0499), amount: 'less than 0.1 dB' },
        { gain: gainFor(0.0501), amount: '0.1 dB' },
    ])('reads a gain of $gain as $amount', ({ gain, amount }) => {
        expect(formatLoweredAmount(gain)).toBe(amount);
    });
});
