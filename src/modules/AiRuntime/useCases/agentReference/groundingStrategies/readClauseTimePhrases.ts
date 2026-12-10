import { type getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';

import { DETERMINER_PATTERN } from './determinerPattern';
import { SONG_SECTION_NOUNS } from './levelClauseWords';
import { normalizePromptText } from './normalizePromptText';
import { type ActionClause } from './promptScope';
import { type QuantityUnit, type StatedQuantity } from './readStatedQuantities';
import { SECTION_RANGE_PREPOSITIONS } from './sectionRangePrepositions';
import { withSingularForm } from './withSingularForm';

/** A kind of time phrase, in the vocabulary an action declares the ones it can honour in. */
export type ClauseTimePhrase = NonNullable<
    NonNullable<ReturnType<typeof getExecutableAppActionGroundingRules>>['timeQualifiers']
>[number];

type PositionPhrase = Extract<ClauseTimePhrase, 'beat-position' | 'bar-position'>;

const COUNT_PHRASES: Partial<Record<QuantityUnit, ClauseTimePhrase>> = { beat: 'beat-count', bar: 'bar-count' };

const RANGE_PHRASES: Readonly<Record<PositionPhrase, ClauseTimePhrase>> = {
    'beat-position': 'beat-range',
    'bar-position': 'bar-range',
};

/** What joins a position to the figure that ends its range: "bars 1 to 8", "bar 5 through bar 8". */
const RANGE_JOIN = /^\S+?\s*(?:to|through|thru|until|till|-|–)\s*(?:(?:bars?|beats?|measures?)\s*)?$/iu;

/** One figure written as a run: "bars 1-8". */
const DASHED_RANGE = /^\d+(?:\.\d+)?\s*[-–]\s*\d/u;

/** The words between a determiner and the section kind it names: "the second chorus", "the last verse". */
const ORDINAL_WORDS: ReadonlySet<string> = new Set([
    'first',
    'second',
    'third',
    'fourth',
    'fifth',
    'next',
    'last',
    'final',
]);

const STRETCH_OPENERS: ReadonlySet<string> = new Set([...SECTION_RANGE_PREPOSITIONS, 'every', 'each', 'except']);

const SECTION_KINDS: ReadonlySet<string> = new Set(SONG_SECTION_NOUNS);

function readPosition(quantity: StatedQuantity): PositionPhrase | null {
    return quantity.unit === 'beat-position' || quantity.unit === 'bar-position' ? quantity.unit : null;
}

/** Whether `end` closes the range `start` opens: joined by a range word, in the same unit or none. */
function closesRange(text: string, start: StatedQuantity, end: StatedQuantity, position: PositionPhrase): boolean {
    if (!RANGE_JOIN.test(text.slice(start.start, end.start))) {
        return false;
    }
    return end.unit === 'none' || readPosition(end) === position;
}

/** Each count, position and range the clause's figures state, a range's end read with its start. */
function readQuantityPhrases({ text, quantities }: ActionClause): ClauseTimePhrase[] {
    const phrases: ClauseTimePhrase[] = [];
    const rangeEnds = new Set<number>();
    for (const [index, quantity] of quantities.entries()) {
        if (rangeEnds.has(index)) {
            continue;
        }
        const count = COUNT_PHRASES[quantity.unit];
        const position = readPosition(quantity);
        const next = quantities[index + 1];
        if (count !== undefined) {
            phrases.push(count);
            continue;
        }
        if (position === null) {
            continue;
        }
        if (DASHED_RANGE.test(text.slice(quantity.start))) {
            phrases.push(RANGE_PHRASES[position]);
            continue;
        }
        if (next !== undefined && closesRange(text, quantity, next, position)) {
            rangeEnds.add(index + 1);
            phrases.push(RANGE_PHRASES[position]);
            continue;
        }
        phrases.push(position);
    }
    return phrases;
}

/** Whether a word stands where a stretch of the song is named: "the chorus", "in the second verse", "for chorus". */
function opensStretch(words: readonly string[], index: number): boolean {
    const before = words[index - 1] ?? '';
    const opener = ORDINAL_WORDS.has(before) ? (words[index - 2] ?? '') : before;
    return DETERMINER_PATTERN.test(opener) || STRETCH_OPENERS.has(opener);
}

/**
 * Whether the clause names a stretch of the song: a section or marker the project names, wherever it stands,
 * or a kind of section after a word that opens one, so "drop a linked copy" names none.
 */
function namesStretch(text: string, placeNames: readonly string[]): boolean {
    const normalized = normalizePromptText(text);
    const padded = ` ${normalized} `;
    const namesPlace = placeNames
        .map(normalizePromptText)
        .some((name) => name.length > 0 && padded.includes(` ${name} `));
    const words = normalized.split(' ');
    const namesKind = words.some(
        (word, index) => withSingularForm(word).some((form) => SECTION_KINDS.has(form)) && opensStretch(words, index)
    );
    return namesPlace || namesKind;
}

/** Every kind of time phrase one action's clause states, each once. */
export function readClauseTimePhrases(clause: ActionClause, placeNames: readonly string[]): ClauseTimePhrase[] {
    const phrases = readQuantityPhrases(clause);
    if (namesStretch(clause.text, placeNames)) {
        phrases.push('section');
    }
    return [...new Set(phrases)];
}
