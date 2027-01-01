import { describe, expect, it } from 'vitest';

import { formatStepDecimals, knobFineDecimals, resolveKnobSteps } from '../knobMath';

describe('resolveKnobSteps', () => {
    it('returns explicit step and fineStep when provided', () => {
        expect(resolveKnobSteps({ min: 1, max: 8, step: 1, fineStep: 1 })).toEqual({ step: 1, fineStep: 1 });
    });

    it('derives fineStep as a tenth of an explicit step when omitted', () => {
        expect(resolveKnobSteps({ min: -24, max: 24, step: 0.1 })).toEqual({ step: 0.1, fineStep: 0.01 });
    });

    it('derives step from range when omitted, clamped at 0.001', () => {
        expect(resolveKnobSteps({})).toEqual({ step: 0.5, fineStep: 0.05 });
        expect(resolveKnobSteps({ min: 0, max: 0.05 })).toEqual({ step: 0.001, fineStep: 0.0001 });
    });
});

describe('knobFineDecimals', () => {
    it.each([
        [1, 0],
        [10, 0],
        [100, 0],
        [0.5, 1],
        [0.1, 1],
        [0.05, 2],
        [0.001, 3],
        [0.0001, 4],
        [0.07 / 10, 3],
        [1e-7, 7],
        [1.5e-7, 8],
        [0, 0],
        [-1, 0],
        [Number.NaN, 0],
        [Number.POSITIVE_INFINITY, 0],
    ])('computes %s fine decimals as %s', (fineStep, expected) => {
        expect(knobFineDecimals(fineStep)).toBe(expected);
    });
});

describe('formatStepDecimals', () => {
    it('keeps round values at printedDecimals', () => {
        expect(formatStepDecimals(0.3, 2, 4)).toBe('0.30');
        expect(formatStepDecimals(3, 1, 2)).toBe('3.0');
        expect(formatStepDecimals(50, 0, 1)).toBe('50');
    });

    it('expands non-round values minimally up to fineDecimals', () => {
        expect(formatStepDecimals(0.305, 2, 4)).toBe('0.305');
        expect(formatStepDecimals(0.3001, 2, 4)).toBe('0.3001');
        expect(formatStepDecimals(3.0500000000000003, 1, 2)).toBe('3.05');
    });

    it('never exceeds fineDecimals when printedDecimals is smaller or equal', () => {
        expect(formatStepDecimals(0.30004, 2, 4)).toBe('0.30');
        expect(formatStepDecimals(0.30014, 2, 4)).toBe('0.3001');
        expect(formatStepDecimals(1.234, 2, 1)).toBe('1.23');
    });
});
