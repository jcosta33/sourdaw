import { describe, it, expect } from 'vitest';

import { formatParameterRange, formatParameterValue, curveLabel } from '../automationLaneConstants';

describe('formatParameterValue — gain', () => {
    it('returns "-∞ dB" for value <= 0', () => {
        expect(formatParameterValue(0, 'gain')).toBe('-∞ dB');
        expect(formatParameterValue(-1, 'gain')).toBe('-∞ dB');
    });

    it('returns dB value for positive gain', () => {
        // 20 * log10(0.5) ≈ -6.0206 → "-6.0 dB"
        expect(formatParameterValue(0.5, 'gain')).toBe('-6.0 dB');
    });

    it('returns "0.0 dB" for unity gain (1.0)', () => {
        expect(formatParameterValue(1, 'gain')).toBe('0.0 dB');
    });

    it('returns positive dB for gain > 1', () => {
        // 20 * log10(2) ≈ 6.0206 → "6.0 dB"
        expect(formatParameterValue(2, 'gain')).toBe('6.0 dB');
    });
});

describe('formatParameterValue — pan', () => {
    it('returns "C" for center (|value| < 0.01)', () => {
        expect(formatParameterValue(0, 'pan')).toBe('C');
        expect(formatParameterValue(0.009, 'pan')).toBe('C');
        expect(formatParameterValue(-0.009, 'pan')).toBe('C');
    });

    it('returns "{N}R" for positive pan (right)', () => {
        expect(formatParameterValue(0.5, 'pan')).toBe('50R');
        expect(formatParameterValue(1, 'pan')).toBe('100R');
    });

    it('returns "{N}L" for negative pan (left)', () => {
        expect(formatParameterValue(-0.25, 'pan')).toBe('25L');
        expect(formatParameterValue(-1, 'pan')).toBe('100L');
    });
});

describe('formatParameterValue — default (percentage)', () => {
    it('returns percentage for non-gain/pan params', () => {
        expect(formatParameterValue(0.5, 'mix')).toBe('50%');
        expect(formatParameterValue(1, 'volume')).toBe('100%');
        expect(formatParameterValue(0, 'reverb')).toBe('0%');
    });
});

describe('formatParameterValue — descriptor units', () => {
    it('formats Hz below 1 kHz in whole Hz and from 1 kHz in one-decimal kHz', () => {
        expect(formatParameterValue(440, 'device-filter:filter-cutoff', 'Hz')).toBe('440 Hz');
        expect(formatParameterValue(2420, 'device-filter:filter-cutoff', 'Hz')).toBe('2.4 kHz');
        expect(formatParameterValue(7442.13, 'device-filter:filter-cutoff', 'Hz')).toBe('7.4 kHz');
        expect(formatParameterValue(10335.76, 'device-filter:filter-cutoff', 'Hz')).toBe('10.3 kHz');
        expect(formatParameterValue(1000, 'device-filter:filter-cutoff', 'Hz')).toBe('1.0 kHz');
    });

    it('formats a percent unit as already-scaled 0..100 without multiplying', () => {
        expect(formatParameterValue(50, 'device-comp:mix', '%')).toBe('50%');
        expect(formatParameterValue(0, 'device-comp:mix', '%')).toBe('0%');
        expect(formatParameterValue(100, 'device-comp:mix', '%')).toBe('100%');
    });

    it('formats dB values in one decimal without converting linear gain', () => {
        expect(formatParameterValue(-6.02, 'device-comp:threshold', 'dB')).toBe('-6.0 dB');
        expect(formatParameterValue(3.04, 'device-comp:makeup', 'dB')).toBe('3.0 dB');
    });

    it('formats milliseconds in ms below 1 s and in seconds from 1 s', () => {
        expect(formatParameterValue(250, 'device-delay:time', 'ms')).toBe('250 ms');
        expect(formatParameterValue(1500, 'device-delay:time', 'ms')).toBe('1.50 s');
    });

    it('formats seconds with two decimals', () => {
        expect(formatParameterValue(0.25, 'device-reverb:decay', 's')).toBe('0.25 s');
        expect(formatParameterValue(2.5, 'device-reverb:decay', 's')).toBe('2.50 s');
    });

    it('formats another declared unit as a fixed-unit value', () => {
        expect(formatParameterValue(2.5, 'device-comp:ratio', ':1')).toBe('2.5 :1');
        expect(formatParameterValue(3, 'device-synth:voices', 'bit')).toBe('3 bit');
    });

    it("keeps today's percent fallback when the descriptor declares no unit", () => {
        expect(formatParameterValue(0.5, 'device-filter:filter-resonance', '')).toBe('50%');
        expect(formatParameterValue(0.5, 'device-filter:filter-resonance', undefined)).toBe('50%');
    });

    it('keeps gain and pan formatting even when a descriptor unit is supplied', () => {
        expect(formatParameterValue(0.5, 'gain', 'dB')).toBe('-6.0 dB');
        expect(formatParameterValue(0.5, 'pan', '')).toBe('50R');
        expect(formatParameterValue(0, 'pan', '%')).toBe('C');
    });
});

describe('formatParameterRange', () => {
    it('keeps the existing unitless percentage range shape', () => {
        expect(formatParameterRange(0.2, 0.8, 'volume')).toBe('20–80%');
        expect(formatParameterRange(0.2, 0.8, 'volume', '')).toBe('20–80%');
    });

    it('formats both range endpoints in a declared unit', () => {
        expect(formatParameterRange(20, 20000, 'device-filter:filter-cutoff', 'Hz')).toBe('20 Hz–20.0 kHz');
        expect(formatParameterRange(20, 80, 'device-comp:mix', '%')).toBe('20%–80%');
    });
});

describe('curveLabel', () => {
    it('returns "S" for s-curve', () => {
        expect(curveLabel('s-curve')).toBe('S');
    });

    it('returns "E" for exponential', () => {
        expect(curveLabel('exponential')).toBe('E');
    });

    it('returns "⌐" for step', () => {
        expect(curveLabel('step')).toBe('⌐');
    });

    it('returns "⊏" for stairs', () => {
        expect(curveLabel('stairs')).toBe('⊏');
    });

    it('returns "~" for smooth', () => {
        expect(curveLabel('smooth')).toBe('~');
    });

    it('returns empty string for linear', () => {
        expect(curveLabel('linear')).toBe('');
    });

    it('returns empty string for bezier', () => {
        expect(curveLabel('bezier')).toBe('');
    });
});
