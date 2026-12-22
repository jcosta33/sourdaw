import { describe, expect, it } from 'vitest';

import { readTrailingConnective } from '../readTrailingConnective';

describe('readTrailingConnective', () => {
    it.each([
        { name: 'no connective', text: 'add a chord', start: 11, joins: false },
        { name: 'a comma and "and"', text: 'add a chord, and ', start: 11, joins: true },
        { name: '"then" in any case', text: 'add a chord THEN', start: 11, joins: true },
        { name: '"and" before a comma', text: 'add a chord and,', start: 11, joins: true },
        { name: 'a comma alone', text: 'add a chord,  ', start: 11, joins: true },
        { name: 'one connective of two', text: 'a chord and then', start: 11, joins: true },
        { name: 'a word ending in "and"', text: 'add a band', start: 10, joins: false },
        { name: 'all whitespace', text: ' \n\t ', start: 0, joins: false },
        { name: 'nothing', text: '', start: 0, joins: false },
    ])('reads $name', ({ text, start, joins }) => {
        expect(readTrailingConnective(text)).toEqual({ start, joins });
    });
});
