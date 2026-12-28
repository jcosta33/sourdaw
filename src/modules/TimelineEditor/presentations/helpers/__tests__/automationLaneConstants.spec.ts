import { describe, it, expect } from 'vitest';

import { getPlatformPlugins } from '#/modules/Arrangement/useCases';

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
        expect(formatParameterValue(50.4, 'device-comp:mix', '%')).toBe('50.4%');
        expect(formatParameterValue(0.6, 'device-comp:mix', '%')).toBe('0.6%');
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
        expect(formatParameterValue(2.5, 'device-comp:ratio', ':1')).toBe('2.5:1');
        expect(formatParameterValue(3, 'device-synth:voices', 'bit')).toBe('3 bit');
    });

    it("keeps today's percent fallback when the descriptor declares no unit", () => {
        expect(formatParameterValue(0.5, 'device-filter:filter-resonance', '')).toBe('50%');
        expect(formatParameterValue(0.5, 'device-filter:filter-resonance', undefined)).toBe('50%');
        expect(formatParameterValue(0.004, 'device-filter:filter-resonance', '')).toBe('0.4%');
        expect(formatParameterValue(0.126, 'device-filter:filter-resonance', '')).toBe('12.6%');
        expect(formatParameterValue(0.003, 'device-filter:filter-resonance', undefined)).toBe('0.3%');
    });

    it('keeps gain and pan formatting even when a descriptor unit is supplied', () => {
        expect(formatParameterValue(0.5, 'gain', 'dB')).toBe('-6.0 dB');
        expect(formatParameterValue(0.5, 'pan', '')).toBe('50R');
        expect(formatParameterValue(0, 'pan', '%')).toBe('C');
    });

    it('formats unitless parameters with a non-normalized range without multiplying by 100 or appending %', () => {
        const grinderGainRange = { minValue: 0, maxValue: 10 };
        expect(formatParameterValue(6.467, 'device-grinder:gain', '', grinderGainRange)).toBe('6.467');
        expect(formatParameterValue(3.862, 'device-grinder:gain', '', grinderGainRange)).toBe('3.862');
        expect(formatParameterValue(6, 'device-grinder:gain', '', grinderGainRange)).toBe('6');
        expect(formatParameterValue(0.5, 'device-grinder:gain', '', grinderGainRange)).toBe('0.5');
        expect(formatParameterValue(0, 'device-grinder:gain', '', grinderGainRange)).toBe('0');
        expect(formatParameterValue(10, 'device-grinder:gain', '', grinderGainRange)).toBe('10');
    });

    it('keeps percentage formatting for unitless parameters with normalized ranges', () => {
        expect(formatParameterValue(0.5, 'mix', '', { minValue: 0, maxValue: 1 })).toBe('50%');
        expect(formatParameterValue(-0.5, 'balance', '', { minValue: -1, maxValue: 1 })).toBe('-50%');
    });

    it('keeps track gain in dB even when a range is passed', () => {
        expect(formatParameterValue(0.5, 'gain', '', { minValue: 0, maxValue: 2 })).toBe('-6.0 dB');
    });

    it('keeps pan formatting in L/C/R', () => {
        expect(formatParameterValue(0, 'pan', '', { minValue: -1, maxValue: 1 })).toBe('C');
        expect(formatParameterValue(0.5, 'pan', '', { minValue: -1, maxValue: 1 })).toBe('50R');
        expect(formatParameterValue(-0.5, 'pan', '', { minValue: -1, maxValue: 1 })).toBe('50L');
    });
});

describe('formatParameterValue — small values keep precision', () => {
    it('keeps sub-unit Hz values instead of rounding them to whole Hz', () => {
        expect(formatParameterValue(0.5, 'device-bacteria:chorusRate', 'Hz')).toBe('0.5 Hz');
        expect(formatParameterValue(1.2, 'device-bacteria:chorusRate', 'Hz')).toBe('1.2 Hz');
        expect(formatParameterValue(1.5, 'device-bacteria:chorusRate', 'Hz')).toBe('1.5 Hz');
        expect(formatParameterValue(0.01, 'device-bacteria:chorusRate', 'Hz')).toBe('0.01 Hz');
        expect(formatParameterValue(123.456, 'device-bacteria:chorusRate', 'Hz')).toBe('123.5 Hz');
        expect(formatParameterValue(562.9347826086959, 'device-bacteria:chorusRate', 'Hz')).toBe('562.9 Hz');
    });

    it('keeps fractional milliseconds and small seconds visible', () => {
        expect(formatParameterValue(0.02, 'device-gluten:attack', 'ms')).toBe('0.02 ms');
        expect(formatParameterValue(0.1, 'device-gluten:attack', 'ms')).toBe('0.1 ms');
        expect(formatParameterValue(0.001, 'device-crumbs:decay', 's')).toBe('0.001 s');
        expect(formatParameterValue(0.0005, 'device-crumbs:decay', 's')).toBe('0.0005 s');
    });

    it('keeps tiny nonzero dB and percent values from rounding to zero', () => {
        expect(formatParameterValue(0.04, 'device-comp:makeup', 'dB')).toBe('0.04 dB');
        expect(formatParameterValue(0.4, 'device-comp:mix', '%')).toBe('0.4%');
    });
});

function descriptorReadoutMeetsContract(parameterId: string, value: number, text: string): boolean {
    if (parameterId === 'gain' && value === 1) {
        // Unity linear gain formats through the gain law as exactly 0.0 dB.
        return text === '0.0 dB';
    }
    return Number.parseFloat(text) !== 0;
}

describe('formatParameterValue — builtin descriptor precision', () => {
    it('never rounds a nonzero descriptor minimum or default to zero', () => {
        let checked = 0;
        for (const plugin of getPlatformPlugins()) {
            for (const parameter of plugin.parameters) {
                if (!['Hz', 'ms', 's', 'dB', '%', ''].includes(parameter.unit)) {
                    continue;
                }
                for (const [label, value] of [
                    ['minimum', parameter.minValue],
                    ['default', parameter.defaultValue],
                ] as const) {
                    if (value === 0) {
                        continue;
                    }
                    checked++;
                    const text = formatParameterValue(value, parameter.id, parameter.unit);
                    const readoutMeetsContract = descriptorReadoutMeetsContract(parameter.id, value, text);
                    expect(readoutMeetsContract, `${plugin.id}.${parameter.id} ${label}`).toBe(true);
                }
            }
        }
        expect(checked).toBeGreaterThan(0);
    });
});

describe('formatParameterRange', () => {
    it('keeps the existing unitless percentage range shape', () => {
        expect(formatParameterRange(0.2, 0.8, 'volume')).toBe('20–80%');
        expect(formatParameterRange(0.2, 0.8, 'volume', { unit: '' })).toBe('20–80%');
    });

    it('formats both range endpoints in a declared unit', () => {
        expect(formatParameterRange(20, 20000, 'device-filter:filter-cutoff', { unit: 'Hz' })).toBe('20 Hz–20.0 kHz');
        expect(formatParameterRange(20, 80, 'device-comp:mix', { unit: '%' })).toBe('20%–80%');
    });

    it('keeps fractional percent precision in the unitless and declared-percent range fallbacks', () => {
        expect(formatParameterRange(0.004, 0.126, 'volume')).toBe('0.4–12.6%');
        expect(formatParameterRange(0.6, 50.4, 'device-comp:mix', { unit: '%' })).toBe('0.6%–50.4%');
    });

    it('formats gain and pan ranges through their own units even when no descriptor unit is supplied', () => {
        expect(formatParameterRange(0.5, 2, 'gain')).toBe('-6.0 dB–6.0 dB');
        expect(formatParameterRange(-1, 1, 'pan')).toBe('100L–100R');
    });

    it('formats unitless non-normalized ranges without multiplying by 100 or appending %', () => {
        expect(
            formatParameterRange(2, 8, 'device-grinder:gain', {
                unit: '',
                parameterRange: { minValue: 0, maxValue: 10 },
            })
        ).toBe('2–8');
    });

    it('keeps percentage range formatting for unitless normalized ranges', () => {
        expect(
            formatParameterRange(0.2, 0.8, 'volume', {
                unit: '',
                parameterRange: { minValue: 0, maxValue: 1 },
            })
        ).toBe('20–80%');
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
