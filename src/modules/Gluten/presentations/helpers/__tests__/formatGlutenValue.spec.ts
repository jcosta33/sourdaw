import { describe, expect, it } from 'vitest';

import { DEFAULT_PATCH } from '../../../models/GlutenPatch';
import {
    describePreset,
    formatSpokenHertz,
    formatSpokenMilliseconds,
    formatSpokenStep,
    formatValue,
} from '../formatGlutenValue';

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

describe('formatSpokenMilliseconds', () => {
    it.each([
        [0.05, '50 µs'],
        [10, '10 ms'],
        [10.1, '10.1 ms'],
        [10.120000000000001, '10.12 ms'],
        [1.001, '1.001 ms'],
        [1000, '1 s'],
        [1001, '1.001 s'],
        [1000.1, '1.0001 s'],
    ])('says %s as %s', (value, expected) => {
        expect(formatSpokenMilliseconds(value)).toBe(expected);
    });
});

describe('formatSpokenHertz', () => {
    it.each([
        [440, '440 Hz'],
        [80.5, '80.5 Hz'],
        [999.96, '1 kHz'],
        [1010, '1.01 kHz'],
        [1001, '1.001 kHz'],
        [1000.1, '1.0001 kHz'],
        [19_999.999999999996, '20 kHz'],
    ])('says %s as %s', (value, expected) => {
        expect(formatSpokenHertz(value)).toBe(expected);
    });
});

describe('formatSpokenStep', () => {
    it.each([
        [3, 0.05, 'dB', '+3 dB'],
        [3.0500000000000003, 0.05, 'dB', '+3.05 dB'],
        [0, 0.05, 'dB', '0 dB'],
        [-0.001, 0.05, 'dB', '0 dB'],
        [-4.55, 0.05, 'dB', '−4.55 dB'],
        [50, 0.1, '%', '50%'],
        [50.1, 0.1, '%', '50.1%'],
        [0.501 * 100, 0.1, '%', '50.1%'],
    ] as const)('says %s, stepped by %s, in %s as %s', (value, finestStep, unit, expected) => {
        expect(formatSpokenStep(value, finestStep, unit)).toBe(expected);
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
