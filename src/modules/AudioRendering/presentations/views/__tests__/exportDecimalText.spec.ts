import { describe, expect, it } from 'vitest';

import { parseDecimalText, readDecimalText, showDecimalText, stepDecimal } from '../exportDecimalText';

describe('readDecimalText', () => {
    it.each([
        ['-3', '-3'],
        ['−3', '-3'],
        [' −3.5 ', '-3.5'],
        ['-1,5', '-1.5'],
        ['-', '-'],
        ['1.', '1.'],
        ['', ''],
    ])('reads %j as %j', (typed, plain) => {
        expect(readDecimalText(typed)).toBe(plain);
    });

    it.each(['a', '--1', '1-', '1.2.3', '1e3'])('refuses %j', (typed) => {
        expect(readDecimalText(typed)).toBeNull();
    });
});

describe('parseDecimalText', () => {
    it('gives no number until a digit is there', () => {
        expect(['', '-', '.'].map(parseDecimalText)).toEqual([null, null, null]);
        expect(parseDecimalText('-3.5')).toBe(-3.5);
    });
});

describe('showDecimalText', () => {
    it('shows a hyphen as a true minus sign', () => {
        expect(showDecimalText('-1.0')).toBe('−1.0');
    });
});

describe('stepDecimal', () => {
    const range = { min: -20, max: 0, step: 0.1 } as const;

    it.each([
        [-1, 'up', -0.9],
        [-1, 'down', -1.1],
        [-1.05, 'up', -1],
        [-1.05, 'down', -1.1],
        [0, 'up', 0],
        [-20, 'down', -20],
    ] as const)('steps %d %s to %d', (value, direction, next) => {
        expect(stepDecimal({ value, direction, ...range })).toBe(next);
    });
});
