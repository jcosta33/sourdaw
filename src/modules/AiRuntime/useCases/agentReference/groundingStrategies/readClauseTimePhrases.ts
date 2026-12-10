import { type getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';

import { DETERMINER_PATTERN } from './determinerPattern';
import { escapeRegExp } from './escapeRegExp';
import { SONG_SECTION_NOUNS } from './levelClauseWords';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { normalizePromptText } from './normalizePromptText';
import { readStatedQuantities, type QuantityUnit, type StatedQuantity } from './readStatedQuantities';
import { SECTION_RANGE_PREPOSITIONS } from './sectionRangePrepositions';
import { withSingularForm } from './withSingularForm';

/** A kind of time phrase, in the vocabulary an action declares the ones it can honour in. */
export type DeclarableTimePhrase = NonNullable<
    NonNullable<ReturnType<typeof getExecutableAppActionGroundingRules>>['timeQualifiers']
>[number];

/**
 * A kind of time phrase a clause states. Beyond those an action can declare, `clock-time` is a time in seconds,
 * milliseconds or minutes, and `unresolved-time` a time no figure states ("bar five", "the last two bars", "the
 * second half"). No action can declare either, so no action honours them.
 */
export type ClauseTimePhrase = DeclarableTimePhrase | 'clock-time' | 'unresolved-time';

/** The names a clause may state: sections and markers, which name a stretch of the song, and every other object. */
export type ClauseObjectNames = { places: readonly string[]; objects: readonly string[] };

type PositionPhrase = Extract<ClauseTimePhrase, 'beat-position' | 'bar-position'>;

const COUNT_PHRASES: Partial<Record<QuantityUnit, ClauseTimePhrase>> = {
    beat: 'beat-count',
    bar: 'bar-count',
    clock: 'clock-time',
};

const RANGE_PHRASES: Readonly<Record<PositionPhrase, ClauseTimePhrase>> = {
    'beat-position': 'beat-range',
    'bar-position': 'bar-range',
};

/** What joins a position to the figure that ends its range: "bars 1 to 8", "bar 5 through bar 8". */
const RANGE_JOIN = /^\S+?\s*(?:to|through|thru|until|till|-|–)\s*(?:(?:bars?|beats?|measures?)\s*)?$/iu;

/** One figure written as a run: "bars 1-8". */
const DASHED_RANGE = /^\d+(?:\.\d+)?\s*[-–]\s*\d/u;

/** A word naming a unit of musical or clock time. */
const TIME_UNIT_WORD =
    /\b(?:bars?|beats?|measures?|downbeats?|seconds?|secs?|milliseconds?|ms|minutes?|mins?|ticks?)\b/giu;

/** "the second" before a noun is an ordinal ("the second chorus"), never a length of time. */
const ORDINAL_SECOND = /^second$/iu;
const ORDINAL_SECOND_OPENER = /\bthe\s+$/iu;

/** A part of the action's target named by its share of it: "the second half", "halfway". */
const PORTION_PHRASE = /\b(?:first|second|last|other)\s+half\b|\bhalfway\b/iu;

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

/** The text with every name blanked, one glyph per character, so a word inside a name states no time. */
function maskNames(text: string, names: readonly string[]): string {
    const longestFirst = names.filter((name) => name.length > 0).toSorted((left, right) => right.length - left.length);
    return longestFirst.reduce((masked, name) => {
        const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, 'giu');
        return masked.replaceAll(pattern, (match) => PROJECT_REFERENCE_MASK_GLYPH.repeat(match.length));
    }, text);
}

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
function readFigurePhrases(text: string, figures: readonly StatedQuantity[]): ClauseTimePhrase[] {
    const phrases: ClauseTimePhrase[] = [];
    const rangeEnds = new Set<number>();
    for (const [index, figure] of figures.entries()) {
        if (rangeEnds.has(index)) {
            continue;
        }
        const count = COUNT_PHRASES[figure.unit];
        const position = readPosition(figure);
        const next = figures[index + 1];
        if (count !== undefined) {
            phrases.push(count);
            continue;
        }
        if (position === null) {
            continue;
        }
        if (DASHED_RANGE.test(text.slice(figure.start))) {
            phrases.push(RANGE_PHRASES[position]);
            continue;
        }
        if (next !== undefined && closesRange(text, figure, next, position)) {
            rangeEnds.add(index + 1);
            phrases.push(RANGE_PHRASES[position]);
            continue;
        }
        phrases.push(position);
    }
    return phrases;
}

function isReadByFigure(figures: readonly StatedQuantity[], index: number): boolean {
    return figures.some((figure) => index >= figure.extent.start && index < figure.extent.end);
}

function isOrdinalSecond(text: string, word: RegExpExecArray): boolean {
    return ORDINAL_SECOND.test(word[0]) && ORDINAL_SECOND_OPENER.test(text.slice(0, word.index));
}

/**
 * Whether the clause states a time no figure resolves: a unit word no figure's quantity reads ("bar five", "the
 * last two bars", "after the first bar") or a portion of the target ("the second half").
 */
function statesUnresolvedTime(text: string, figures: readonly StatedQuantity[]): boolean {
    const unreadUnitWord = [...text.matchAll(TIME_UNIT_WORD)].some(
        (word) => !isReadByFigure(figures, word.index) && !isOrdinalSecond(text, word)
    );
    return unreadUnitWord || PORTION_PHRASE.test(text);
}

/** Whether a word stands where a stretch of the song is named: "the chorus", "in the second verse", "for chorus". */
function opensStretch(words: readonly string[], index: number): boolean {
    const before = words[index - 1] ?? '';
    const opener = ORDINAL_WORDS.has(before) ? (words[index - 2] ?? '') : before;
    return DETERMINER_PATTERN.test(opener) || STRETCH_OPENERS.has(opener);
}

function namesPlace(text: string, places: readonly string[]): boolean {
    const padded = ` ${normalizePromptText(text)} `;
    return places.map(normalizePromptText).some((name) => name.length > 0 && padded.includes(` ${name} `));
}

/** Whether the masked clause names a kind of section after a word that opens one, so "drop a linked copy" names none. */
function namesSectionKind(masked: string): boolean {
    const words = normalizePromptText(masked).split(' ');
    return words.some(
        (word, index) => withSingularForm(word).some((form) => SECTION_KINDS.has(form)) && opensStretch(words, index)
    );
}

/**
 * Every kind of time phrase one action's clause states, each once. A section or marker the project names counts
 * wherever it stands; every other project name is blanked first, so "the Drum Beat clip" states no time.
 */
export function readClauseTimePhrases(text: string, names: ClauseObjectNames): ClauseTimePhrase[] {
    const masked = maskNames(text, [...names.places, ...names.objects]);
    const figures = readStatedQuantities(masked).filter((quantity) => quantity.written === 'figure');
    const phrases = readFigurePhrases(masked, figures);
    if (statesUnresolvedTime(masked, figures)) {
        phrases.push('unresolved-time');
    }
    if (namesPlace(text, names.places) || namesSectionKind(masked)) {
        phrases.push('section');
    }
    return [...new Set(phrases)];
}
