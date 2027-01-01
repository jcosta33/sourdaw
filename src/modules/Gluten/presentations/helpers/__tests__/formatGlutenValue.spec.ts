import { describe, expect, it } from 'vitest';

import { DEFAULT_PATCH } from '../../../models/GlutenPatch';
import { describePreset, formatGlutenKnobValue, formatValue } from '../formatGlutenValue';

describe('formatValue', () => {
    it.each([
        [0.5, undefined, '0.50'],
        [3, 'dB', '+3.0 dB'],
        [0, 'dB', '0.0 dB'],
        [-18, 'dB', '−18.0 dB'],
        [6, 'dB-width', '6.0 dB'],
        [0, 'dB-width', '0.0 dB'],
        [4, ':1', '4.0:1'],
        [19.5, ':1', '19.5:1'],
        [20, ':1', '∞:1'],
        [0.254, 'mix', '25%'],
        [0.756, 'link', '76%'],
        [0.5, 'ms', '500 µs'],
        [1, 'ms', '1 ms'],
        [1.23, 'ms', '1.23 ms'],
        [1.5, 'ms', '1.5 ms'],
        [2.34, 'ms', '2.3 ms'],
        [999, 'ms', '999 ms'],
        [1000, 'ms', '1.00 s'],
        [1500, 'ms', '1.50 s'],
        [999, 'Hz', '999 Hz'],
        [1000, 'Hz', '1.0 kHz'],
        [2, 'st', '2.00 st'],
    ])('prints %s with unit %s as %s', (value, unit, expected) => {
        expect(formatValue(value, unit)).toBe(expected);
    });
});

describe('formatGlutenKnobValue for ms', () => {
    it.each([
        [0.05, 3, '50 µs'],
        [0.05, 4, '50 µs'],
        [0.0501, 4, '50.1 µs'],
        [0.9999, 2, '1 ms'],
        [0.9999, 3, '1 ms'],
        [10, 2, '10 ms'],
        [10.1, 2, '10.1 ms'],
        [10.120000000000001, 2, '10.12 ms'],
        [1.001, 3, '1.001 ms'],
        [999.96, 1, '1.00 s'],
        [1000, 1, '1.00 s'],
        [1001, 1, '1.001 s'],
        [1000.1, 1, '1.0001 s'],
        [0.05, 2, '50 µs'],
        [1.55, 2, '1.55 ms'],
        [2.05, 2, '2.05 ms'],
        [12, 2, '12 ms'],
        [12.05, 2, '12.05 ms'],
    ])('formats %s ms with fineDecimals %s as %s', (value, fineDecimals, expected) => {
        expect(formatGlutenKnobValue(value, fineDecimals, 'ms')).toBe(expected);
    });
});

describe('formatGlutenKnobValue for Hz', () => {
    it.each([
        [440, 1, '440 Hz'],
        [80.5, 1, '80.5 Hz'],
        [999.96, 1, '1 kHz'],
        [1010, 0, '1.01 kHz'],
        [1001, 0, '1.001 kHz'],
        [1000.1, 1, '1.0001 kHz'],
        [19_999.999999999996, 0, '20 kHz'],
    ])('formats %s Hz with fineDecimals %s as %s', (value, fineDecimals, expected) => {
        expect(formatGlutenKnobValue(value, fineDecimals, 'Hz')).toBe(expected);
    });
});

describe('formatGlutenKnobValue for stepped units', () => {
    it.each([
        [3, 2, 'dB', '+3.0 dB'],
        [3.0500000000000003, 2, 'dB', '+3.05 dB'],
        [0, 2, 'dB', '0.0 dB'],
        [-4.55, 2, 'dB', '−4.55 dB'],
        [-17.95, 2, 'dB', '−17.95 dB'],
        [6, 2, 'dB-width', '6.0 dB'],
        [6.05, 2, 'dB-width', '6.05 dB'],
        [8, 2, ':1', '8.0:1'],
        [4.05, 2, ':1', '4.05:1'],
        [20, 2, ':1', '∞:1'],
        [50, 1, '%', '50%'],
        [50.1, 1, '%', '50.1%'],
        [0.501, 3, 'mix', '50.1%'],
        [0.65, 3, 'link', '65%'],
        [0.651, 3, 'link', '65.1%'],
        [0.25, 3, undefined, '0.25'],
        [0.251, 3, undefined, '0.251'],
        [0.01, 4, 'thousandths', '0.010'],
        [0.003, 4, 'thousandths', '0.003'],
        [0.0031, 4, 'thousandths', '0.0031'],
    ] as const)('formats %s with fineDecimals %s in %s as %s', (value, fineDecimals, unit, expected) => {
        expect(formatGlutenKnobValue(value, fineDecimals, unit)).toBe(expected);
    });

    it.each([
        [-0.001, 'dB'],
        [0.001, 'dB'],
        [-18, 'dB'],
        [6, 'dB-width'],
        [19.5, ':1'],
        [0.5, undefined],
    ] as const)('formats %s in %s at coarse precision when fineDecimals matches coarse step', (value, unit) => {
        expect(formatGlutenKnobValue(value, 1, unit)).toBe(formatValue(value, unit));
    });
});

describe('describePreset', () => {
    it('names the topology, then the ratio and the threshold', () => {
        const patch = { ...DEFAULT_PATCH, topology: 'fet', ratio: 8, threshold: -20 } as const;

        expect(describePreset(patch)).toBe('FET · 8.0:1 · −20.0 dB');
    });

    it('reads Auto for a ratio nothing hears, and the number when the second stage uses it', () => {
        const opto = { ...DEFAULT_PATCH, topology: 'opto', blendTopology: 'vca', ratio: 8, threshold: -20 } as const;

        expect(describePreset({ ...opto, blendAmount: 0 })).toBe('Opto · Auto · −20.0 dB');
        expect(describePreset({ ...opto, blendAmount: 0.5 })).toBe('Opto · 8.0:1 · −20.0 dB');
    });
});
