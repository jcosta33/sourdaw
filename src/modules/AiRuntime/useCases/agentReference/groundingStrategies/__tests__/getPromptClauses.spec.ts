import { describe, expect, it } from 'vitest';

import { getPromptClauses } from '../getPromptClauses';

function clauseTexts(prompt: string): string[] {
    return getPromptClauses(prompt, prompt).map((clause) => clause.text.trim());
}

describe('getPromptClauses', () => {
    it('ends a clause at a connector wherever its whitespace run starts', () => {
        expect(clauseTexts('raise Drums   and then cut Bass')).toEqual(['raise Drums', 'cut Bass']);
        expect(clauseTexts('mute Drums,\n and solo Bass')).toEqual(['mute Drums', 'solo Bass']);
        expect(clauseTexts('mute Drums.\n\n  but solo Bass; pan Keys')).toEqual([
            'mute Drums',
            'solo Bass',
            'pan Keys',
        ]);
    });

    it('does not split a clause on the abbreviation period in approx.', () => {
        expect(clauseTexts('lower Vocals by approx. 5%')).toEqual(['lower Vocals by approx. 5%']);
    });

    it.each([
        ['set loop between 0 and mute Drums', ['set loop between 0', 'mute Drums']],
        ['set the loop between bar 1 and lower Vocals to 50%', ['set the loop between bar 1', 'lower Vocals to 50%']],
        ['add reverb between the intro and mute Drums', ['add reverb between the intro', 'mute Drums']],
        ['raise Vocals to one hundred and 2 tracks muted', ['raise Vocals to one hundred', '2 tracks muted']],
    ])('still splits "%s" on coordinating "and"', (prompt, expected) => {
        expect(clauseTexts(prompt)).toEqual(expected);
    });

    it.each([
        'lower Vocals to between 50% and 60%',
        'lower Vocals to between 50% and sixty percent',
        'lower Vocals to between fifty percent and sixty percent',
        'lower Vocals to between minus ten dB and minus five dB',
        'set Vocals volume to one hundred and five percent',
    ])('keeps "%s" as a single clause', (prompt) => {
        expect(clauseTexts(prompt)).toEqual([prompt]);
    });

    it('reads a long whitespace run without rescanning it from every position', () => {
        const run = ' '.repeat(200_000);

        const clauses = getPromptClauses(`mute Drums${run}please, solo Bass`, `mute Drums${run}please, solo Bass`);

        expect(clauses.map((clause) => clause.text.length)).toEqual([10 + run.length + 6, 10]);
    });
});
