import { findPromptNumbers } from './findPromptNumbers';
import {
    ABSOLUTE_CONNECTORS,
    LEVEL_LANDING_WORDS,
    LOUDER_RANGE_VERBS,
    LOUDER_SCOPE_PHRASES,
    LOUDER_SUFFIXES,
    PERCENT_CHANGE_SUFFIXES,
    PERCENT_CHANGE_WORDS,
    QUALIFIED_CHANGE_PHRASES,
    QUIETER_RANGE_VERBS,
    QUIETER_SCOPE_PHRASES,
    QUIETER_SUFFIXES,
    RELATIVE_CONNECTORS,
    type PromptNumber,
} from './levelFigureWords';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { normalizePromptText } from './normalizePromptText';

/** `%` (or the full-width form) after optional whitespace, then the words that name a percent. */
const PERCENT_SIGN_PATTERN = /^\s*[%％]/u;

const PERCENT_WORD_PATTERN = /^\s*(?:percentage\s+points?|per[\s-]?cent|pct)\b/iu;

const PAN_SIDE_BEFORE_PATTERN = /\b(?:left|right)\s*$/iu;

const PAN_SIDE_AFTER_PATTERN = /^\s*(?:left|right)\b/iu;

/** Where the figure's percent unit ends, or `null` when it states no percent. */
function getPercentUnitEnd(maskedScope: string, number: PromptNumber): number | null {
    if (number.raw.endsWith('%')) {
        return number.end;
    }
    const rest = maskedScope.slice(number.end);
    const unit = PERCENT_SIGN_PATTERN.exec(rest) ?? PERCENT_WORD_PATTERN.exec(rest);
    return unit ? number.end + unit[0].length : null;
}

/** "pan it 20% left" and "pan Drums left 20%" place a pan, which is not a level. */
function isPanFigure(maskedScope: string, number: PromptNumber, unitEnd: number): boolean {
    return (
        PAN_SIDE_BEFORE_PATTERN.test(maskedScope.slice(0, number.index)) ||
        PAN_SIDE_AFTER_PATTERN.test(maskedScope.slice(unitEnd))
    );
}

const MASK_RUN_PATTERN = new RegExp(`${PROJECT_REFERENCE_MASK_GLYPH}+`, 'gu');

/** Stands in for a masked reference: never a governing or landing word. */
const REFERENCE_WORD = 'zzreference';

/** The first word right after the unit, with whitespace before it and no punctuation between. */
const FOLLOWING_WORD_PATTERN = /^\s+([\p{L}]+)/u;

/** "60% more or less" is an idiom for "about 60%", not a comparative. */
const MORE_OR_LESS_PATTERN = /^\s+or\s+(?:less|more)\b/iu;

/**
 * "from 80% down to 60%" names a path to a landing: "down" or "up" that leads on to a landing
 * connector describes how the level gets to the next figure, not a change of this one.
 */
const LANDING_AFTER_DIRECTION_PATTERN = /^\s+(?:to|into|onto|until|till)\b/iu;

/** "60% up front" means forward in the mix: "up" before "front" never states a change. */
const FRONT_AFTER_UP_PATTERN = /^\s+front\b/iu;

const DIRECTION_WORDS: ReadonlySet<string> = new Set(['down', 'up']);

const CHANGE_SUFFIXES: ReadonlySet<string> = new Set([
    ...QUIETER_SUFFIXES,
    ...LOUDER_SUFFIXES,
    ...PERCENT_CHANGE_SUFFIXES,
]);

/** Words that sign the figure that follows them: "minus 5%" lowers by 5. */
const SIGN_WORDS: ReadonlySet<string> = new Set(['minus', 'plus']);

function toWordSequences(phrases: readonly string[]): (readonly string[])[] {
    return phrases.map((phrase) => phrase.split(' '));
}

const SCOPE_VERB_SEQUENCES = toWordSequences([
    ...QUIETER_SCOPE_PHRASES,
    ...LOUDER_SCOPE_PHRASES,
    ...QUIETER_RANGE_VERBS,
    ...LOUDER_RANGE_VERBS,
]);

const QUALIFIED_CHANGE_SEQUENCES = toWordSequences(QUALIFIED_CHANGE_PHRASES);

function endsWithWords(words: readonly string[], phrase: readonly string[]): boolean {
    if (phrase.length > words.length) {
        return false;
    }
    const tail = words.slice(words.length - phrase.length);
    return phrase.every((word, position) => tail[position] === word);
}

/** The words before the figure, each masked reference standing as one word. */
function readWordsBefore(maskedScope: string, number: PromptNumber): string[] {
    const preceding = maskedScope.slice(0, number.index).replaceAll(MASK_RUN_PATTERN, ` ${REFERENCE_WORD} `);
    return normalizePromptText(preceding).split(' ');
}

/**
 * Whether "to" or "at" directly precedes the figure, so the figure is where the level lands. The
 * normalizer may leave a trailing empty word, which is skipped.
 */
function isLandedOnDirectly(maskedScope: string, number: PromptNumber): boolean {
    const lastWord = readWordsBefore(maskedScope, number).findLast((word) => word !== '') ?? '';
    return ABSOLUTE_CONNECTORS.has(lastWord);
}

/**
 * Whether the suffix word reads as part of a landing rather than a change:
 * - "from 80% down to 60%" names a path to a landing, and "60% up front" means forward in the mix;
 * - a direction or change-noun word after "to 60%" or "at 60%" trails a landing ("to 60% up
 *   front", "at 60% cut through the mix"). The quieter and louder comparatives are not exempt,
 *   since "to 5% quieter" still states a change.
 */
function isTrailingLanding(maskedScope: string, number: PromptNumber, word: string, afterWord: string): boolean {
    if (DIRECTION_WORDS.has(word) && LANDING_AFTER_DIRECTION_PATTERN.test(afterWord)) {
        return true;
    }
    if (word === 'up' && FRONT_AFTER_UP_PATTERN.test(afterWord)) {
        return true;
    }
    return PERCENT_CHANGE_SUFFIXES.has(word) && isLandedOnDirectly(maskedScope, number);
}

/**
 * Whether a quieter, louder or direction word follows the unit directly ("5% quieter", "5% down",
 * "10% extra level"). That states a change whatever precedes the figure, unless the word only
 * trails a landing.
 */
function isFollowedByChangeWord(maskedScope: string, number: PromptNumber, unitEnd: number): boolean {
    const rest = maskedScope.slice(unitEnd);
    const match = FOLLOWING_WORD_PATTERN.exec(rest);
    const word = match?.[1]?.toLowerCase() ?? '';
    if (!CHANGE_SUFFIXES.has(word)) {
        return false;
    }
    const afterWord = rest.slice((match?.[0] ?? '').length);
    if (isTrailingLanding(maskedScope, number, word, afterWord)) {
        return false;
    }
    return !((word === 'more' || word === 'less') && MORE_OR_LESS_PATTERN.test(afterWord));
}

/**
 * Whether the words up to and including `end` close on a governing phrase: a connector, a sign
 * word, an inflected change word, or a scope verb or qualified phrase.
 */
function endsOnGoverningPhrase(words: readonly string[], end: number): boolean {
    const upToWord = words.slice(0, end + 1);
    const word = words[end] ?? '';
    return (
        RELATIVE_CONNECTORS.has(word) ||
        SIGN_WORDS.has(word) ||
        PERCENT_CHANGE_WORDS.has(word) ||
        SCOPE_VERB_SEQUENCES.some((sequence) => endsWithWords(upToWord, sequence)) ||
        QUALIFIED_CHANGE_SEQUENCES.some((sequence) => endsWithWords(upToWord, sequence))
    );
}

/** A landing word before a masked reference names a destination ("send Vocals to Reverb"). */
function isDestinationWord(words: readonly string[], index: number): boolean {
    return words[index + 1] === REFERENCE_WORD;
}

/**
 * Whether a change word governs the figure: walking back from it, a governing phrase is reached
 * before any landing word. Punctuation never stops the walk, and no other word does either.
 */
function isGovernedByChangeWord(maskedScope: string, number: PromptNumber): boolean {
    const words = readWordsBefore(maskedScope, number);
    for (let index = words.length - 1; index >= 0; index -= 1) {
        if (endsOnGoverningPhrase(words, index)) {
            return true;
        }
        if (LEVEL_LANDING_WORDS.has(words[index] ?? '') && !isDestinationWord(words, index)) {
            return false;
        }
    }
    return false;
}

function statesChange(maskedScope: string, number: PromptNumber, unitEnd: number): boolean {
    return (
        isFollowedByChangeWord(maskedScope, number, unitEnd) ||
        number.raw.startsWith('+') ||
        isGovernedByChangeWord(maskedScope, number)
    );
}

/**
 * The first percent figure the scope states as a change, or `null` when it states none.
 *
 * Once a change word governs a figure, refusal is the default, because a wrong edit is worse than
 * a refusal: walking back from the figure, a scope verb, an inflected change word ("lowered",
 * "dropped", "reduction"), a relative connector ("by", "down", "up") or "minus"/"plus" governs it
 * across any hedge, article, name or punctuation, until a landing word ("to", "at", "so",
 * "until", "currently" ...) ends the governance. A quieter, louder or direction word right after
 * the unit ("5% quieter", "5% down", "10% extra"), or a leading `+`, states a change on its own.
 * Wording with no change word grounds as before, and a pan figure sharing the scope is not a
 * level and never counts.
 */
export function findRelativePercentFigure(maskedScope: string): PromptNumber | null {
    for (const number of findPromptNumbers(maskedScope)) {
        const unitEnd = getPercentUnitEnd(maskedScope, number);
        if (
            unitEnd !== null &&
            !isPanFigure(maskedScope, number, unitEnd) &&
            statesChange(maskedScope, number, unitEnd)
        ) {
            return number;
        }
    }
    return null;
}
