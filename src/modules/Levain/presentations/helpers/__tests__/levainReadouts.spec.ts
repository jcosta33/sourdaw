import { describe, expect, it } from 'vitest';

import {
    levelText,
    panText,
    percentText,
    spokenPanText,
    timeScaleText,
    toneText,
    vibratoText,
} from '../levainReadouts';

describe('Levain knob readouts', () => {
    it.each([
        [0, '−6.0 dB'],
        [0.5, '0.0 dB'],
        [0.6, '+1.2 dB'],
        [1, '+6.0 dB'],
    ])('prints Tone at %s as the tilt the engine applies', (value, text) => {
        expect(toneText(value)).toBe(text);
    });

    it.each([
        [0, '0.3×'],
        [0.5, '1.0×'],
        [0.625, '1.4×'],
        [1, '4.0×'],
    ])('prints Attack and Release at %s as the factor the engine scales time by', (value, text) => {
        expect(timeScaleText(value)).toBe(text);
    });

    it('says a time factor finer than it prints it', () => {
        expect(timeScaleText(0, 2)).toBe('0.25×');
    });

    it('prints Vibrato as its depth in cents', () => {
        expect(vibratoText(0.28, 50)).toBe('14 ct');
    });

    it('prints a share as whole percent', () => {
        expect(percentText(0.624)).toBe('62%');
        expect(percentText(2)).toBe('200%');
    });

    it('prints a mic level in decibels, down to silence', () => {
        expect(levelText(1)).toBe('0.0 dB');
        expect(levelText(0.5)).toBe('−6.0 dB');
        expect(levelText(0)).toBe('−∞ dB');
    });

    it.each([
        [0, 'C'],
        [0.5, 'R50'],
        [-1, 'L100'],
    ])('prints a pan of %s as %s', (value, text) => {
        expect(panText(value)).toBe(text);
    });

    it.each([
        [0, 'Centre'],
        [0.5, 'Right 50%'],
        [-1, 'Left 100%'],
    ])('says a pan of %s as %s', (value, text) => {
        expect(spokenPanText(value)).toBe(text);
    });
});
