import { findPromptNumbers } from './findPromptNumbers';
import {
    FIGURE_APPROACH_WORDS,
    LEVEL_LANDING_PHRASES,
    LEVEL_LANDING_WORDS,
    LOUDER_RANGE_VERBS,
    LOUDER_SCOPE_PHRASES,
    LOUDER_SUFFIXES,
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

const COMPARATIVE_SUFFIXES: ReadonlySet<string> = new Set([...QUIETER_SUFFIXES, ...LOUDER_SUFFIXES]);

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

const LANDING_PHRASE_SEQUENCES = toWordSequences(LEVEL_LANDING_PHRASES);

function endsWithWords(words: readonly string[], phrase: readonly string[]): boolean {
    if (phrase.length > words.length) {
        return false;
    }
    const tail = words.slice(words.length - phrase.length);
    return phrase.every((word, position) => tail[position] === word);
}

/**
 * Whether a quieter or louder word follows the unit directly ("5% quieter"). That states a
 * change whatever precedes the figure.
 */
function isFollowedByComparative(maskedScope: string, unitEnd: number): boolean {
    const rest = maskedScope.slice(unitEnd);
    const match = FOLLOWING_WORD_PATTERN.exec(rest);
    const word = match?.[1]?.toLowerCase() ?? '';
    if (!COMPARATIVE_SUFFIXES.has(word)) {
        return false;
    }
    const afterWord = rest.slice((match?.[0] ?? '').length);
    return !((word === 'more' || word === 'less') && MORE_OR_LESS_PATTERN.test(afterWord));
}

/** The words before the figure, each masked reference standing as one word. */
function readWordsBefore(maskedScope: string, number: PromptNumber): string[] {
    const preceding = maskedScope.slice(0, number.index).replaceAll(MASK_RUN_PATTERN, ` ${REFERENCE_WORD} `);
    return normalizePromptText(preceding).split(' ');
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

/** Whether the words up to and including `end` close on a phrase that lands the figure after it. */
function endsOnLandingPhrase(words: readonly string[], end: number): boolean {
    const upToWord = words.slice(0, end + 1);
    return LANDING_PHRASE_SEQUENCES.some((sequence) => endsWithWords(upToWord, sequence));
}

/** "down toward 60%": an approach word directly before the figure lands it. */
function isLandedByApproachWord(words: readonly string[]): boolean {
    const lastWord = words.findLast((word) => word !== '') ?? '';
    return FIGURE_APPROACH_WORDS.has(lastWord);
}

/**
 * Whether a change word governs the figure: walking back from it, a governing phrase is reached
 * before any landing word or phrase. Punctuation never stops the walk, and no other word does
 * either.
 */
function isGovernedByChangeWord(maskedScope: string, number: PromptNumber): boolean {
    const words = readWordsBefore(maskedScope, number);
    if (isLandedByApproachWord(words)) {
        return false;
    }
    for (let index = words.length - 1; index >= 0; index -= 1) {
        if (endsOnLandingPhrase(words, index)) {
            return false;
        }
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
        isFollowedByComparative(maskedScope, unitEnd) ||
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
 * "until", "currently" ...) ends the governance. A quieter or louder word right after the unit
 * ("5% quieter"), or a leading `+`, states a change on its own. Wording with no change word
 * grounds as before, and a pan figure sharing the scope is not a level and never counts.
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
