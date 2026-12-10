import { describe, expect, it } from 'vitest';

import { refuseUndeclaredTimePhrases } from '../refuseUndeclaredTimePhrases';

type Declared = Parameters<typeof refuseUndeclaredTimePhrases>[0]['declared'];

const BEAT_POSITION: Declared = ['beat-position'];
const NOTHING: Declared = [];
const SINGLE_BAR_EDIT: Declared = ['bar-position', 'bar-count', 'section'];
const COUNTS: Declared = ['bar-count', 'beat-count'];
const RANGE_EDIT: Declared = ['bar-position', 'bar-range', 'beat-range', 'bar-count', 'section'];

const WORDS = 'a time phrase in words';
const CLOCK = 'a clock time';

type Names = { places?: readonly string[]; objects?: readonly string[] };

function refuse(declared: Declared, text: string, { places = [], objects = [] }: Names = {}): string | null {
    return refuseUndeclaredTimePhrases({ declared }, text, { places, objects });
}

function cannotHonour(phrase: string): string {
    return `The request states ${phrase} this command cannot honour`;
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
        ['an ordinal second before a section kind, which is no clock unit', RANGE_EDIT, 'delete the second chorus'],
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
        ['bars spelled in words', NOTHING, 'from bar five to bar eight', WORDS],
        ['a spelled count of bars', NOTHING, 'the last two bars of the clip', WORDS],
        ['a spelled count even where bar counts are declared', SINGLE_BAR_EDIT, 'insert two bars at bar 9', WORDS],
        ['a bar named by an ordinal', NOTHING, 'after the first bar', WORDS],
        ['a vague count of bars', NOTHING, 'for a couple of bars', WORDS],
        ['a few measures', NOTHING, 'for a few measures', WORDS],
        ['the downbeat', NOTHING, 'from the downbeat', WORDS],
        ['ticks', NOTHING, 'for 3 ticks', WORDS],
        ['a second in words', NOTHING, 'for a second', WORDS],
        ['a portion of the target', NOTHING, 'the second half of the clip', WORDS],
        ['the other half', NOTHING, 'the other half of the track', WORDS],
        ['halfway', NOTHING, 'halfway through the clip', WORDS],
        ['seconds with a figure', NOTHING, 'the last 2 seconds of the clip', CLOCK],
        ['milliseconds with a figure', NOTHING, 'for 500 ms', CLOCK],
        ['minutes with a figure', RANGE_EDIT, 'delete 2 minutes at bar 9', CLOCK],
    ])('refuses %s', (_name, declared, text, phrase) => {
        expect(refuse(declared, text)).toBe(cannotHonour(phrase));
    });

    it('refuses a section or marker the project names, wherever it stands', () => {
        expect(refuse(NOTHING, 'clear the chord track before Big Finish', { places: ['Big Finish'] })).toBe(
            cannotHonour('a section or marker')
        );
        expect(refuse(NOTHING, 'clear the chord track before Big Finish')).toBeNull();
    });

    it('reads a place name holding a time word as that place, never as the word', () => {
        expect(refuse(NOTHING, 'clear the chord track before Beat Drop', { places: ['Beat Drop'] })).toBe(
            cannotHonour('a section or marker')
        );
        expect(refuse(['section'], 'clear the chord track before Beat Drop', { places: ['Beat Drop'] })).toBeNull();
    });

    it.each([
        ['a clip', 'reverse the Drum Beat clip', 'Drum Beat'],
        ['a track', 'unfreeze the Beats track', 'Beats'],
        ['a device', 'reverse the clip before the Beat Repeat device', 'Beat Repeat'],
        ['a figure inside a name', 'reverse the Take 2 Seconds clip', 'Take 2 Seconds'],
    ])('reads no time word inside the name of %s', (_kind, text, object) => {
        expect(refuse(NOTHING, text, { objects: [object] })).toBeNull();
        expect(refuse(NOTHING, text)).not.toBeNull();
    });

    it('names the argument a declared time phrase binds to', () => {
        expect(
            refuseUndeclaredTimePhrases({ declared: BEAT_POSITION, argument: 'startBeat' }, 'at bar 3 beat 2', {
                places: [],
                objects: [],
            })
        ).toBe(`${cannotHonour('a bar position')}; startBeat takes only a beat position`);
    });
});
