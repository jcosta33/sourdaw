import { describe, expect, it } from 'vitest';

import { readStatedQuantities } from '../readStatedQuantities';
import { refuseUndeclaredTimePhrases } from '../refuseUndeclaredTimePhrases';

type Declared = Parameters<typeof refuseUndeclaredTimePhrases>[0];

const BEAT_POSITION: Declared = ['beat-position'];
const NOTHING: Declared = [];
const SINGLE_BAR_EDIT: Declared = ['bar-position', 'bar-count', 'section'];
const COUNTS: Declared = ['bar-count', 'beat-count'];
const RANGE_EDIT: Declared = ['bar-position', 'bar-range', 'beat-range', 'bar-count', 'section'];

function refuse(declared: Declared, text: string, placeNames: readonly string[] = []): string | null {
    return refuseUndeclaredTimePhrases(declared, { text, quantities: readStatedQuantities(text) }, placeNames);
}

describe('refuseUndeclaredTimePhrases', () => {
    it.each([
        ['a declared beat position', BEAT_POSITION, 'make a pattern instance of □ onto the □ track at beat 16'],
        ['a verb that is also a section kind', BEAT_POSITION, 'drop a linked copy of □ on □ at beat 16'],
        ['no time phrase', NOTHING, 'turn off chord track'],
        ['a declared bar count and bar position', SINGLE_BAR_EDIT, 'insert 2 bars at bar 9'],
        ['a meter, which is no time phrase', SINGLE_BAR_EDIT, 'add a time signature change to 3/4 at bar 9'],
        ['a declared range of bars', RANGE_EDIT, 'delete bars 5 to 8'],
        ['a declared range of beats', RANGE_EDIT, 'delete beats 16 to 32'],
        ['a declared section', RANGE_EDIT, 'delete the last 4 bars before the chorus'],
        ["a count after an earlier count's unit word, which opens no position", COUNTS, 'insert 2 bars 4 beats'],
    ])('admits %s', (_name, declared, text) => {
        expect(refuse(declared, text)).toBeNull();
    });

    it.each([
        ['a bar before a beat', BEAT_POSITION, 'at bar 3 beat 2', 'a bar position'],
        ['a bar after a beat', BEAT_POSITION, 'at beat 2 of bar 3', 'a bar position'],
        ['a range of beats', BEAT_POSITION, 'from beat 2 to beat 4', 'a range of beats'],
        ['a range of bars', NOTHING, 'except bars 1 to 8', 'a range of bars'],
        ['a dashed range of bars', NOTHING, 'in bars 1-8', 'a range of bars'],
        ['an open bar position', NOTHING, 'after bar 8', 'a bar position'],
        ['a count of beats', SINGLE_BAR_EDIT, 'insert 4 beats at bar 9', 'a count of beats'],
        ['a range of bars at a single-bar edit', SINGLE_BAR_EDIT, 'insert 2 bars at bars 9 to 12', 'a range of bars'],
        ['a section kind', NOTHING, 'for the chorus only', 'a section or marker'],
        ['an ordinal section kind', NOTHING, 'in the second verse', 'a section or marker'],
    ])('refuses %s', (_name, declared, text, phrase) => {
        expect(refuse(declared, text)).toBe(`The request states ${phrase} this command cannot honour`);
    });

    it('refuses a section or marker the project names, wherever it stands', () => {
        expect(refuse(NOTHING, 'clear the chord track before Big Finish', ['Big Finish'])).toBe(
            'The request states a section or marker this command cannot honour'
        );
        expect(refuse(NOTHING, 'clear the chord track before Big Finish')).toBeNull();
    });
});
