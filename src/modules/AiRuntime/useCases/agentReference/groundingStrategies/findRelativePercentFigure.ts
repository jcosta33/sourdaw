import { findPromptNumbers } from './findPromptNumbers';
import {
    ABSOLUTE_CONNECTORS,
    ARTICLES,
    LANDING_COPULAS,
    LANDING_HEDGE_PHRASES,
    LOUDER_SUFFIXES,
    QUIETER_SUFFIXES,
    type PromptNumber,
} from './levelFigureWords';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { normalizePromptText } from './normalizePromptText';
import { readFigureChange } from './readFigureChange';

/** The word "percent" or "per cent" directly after a figure. */
const PERCENT_WORD_PATTERN = /^\s*per\s?cent\b/iu;

const PAN_SIDE_BEFORE_PATTERN = /\b(?:left|right)\s*$/iu;

const PAN_SIDE_AFTER_PATTERN = /^\s*(?:left|right)\b/iu;

/** Where the figure's percent unit ends, or `null` when it states no percent. */
function getPercentUnitEnd(maskedScope: string, number: PromptNumber): number | null {
    if (number.raw.endsWith('%')) {
        return number.end;
    }
    const word = PERCENT_WORD_PATTERN.exec(maskedScope.slice(number.end));
    return word ? number.end + word[0].length : null;
}

/** "pan it 20% left" and "pan Drums left 20%" place a pan, which is not a level. */
function isPanFigure(maskedScope: string, number: PromptNumber, unitEnd: number): boolean {
    return (
        PAN_SIDE_BEFORE_PATTERN.test(maskedScope.slice(0, number.index)) ||
        PAN_SIDE_AFTER_PATTERN.test(maskedScope.slice(unitEnd))
    );
}

/** Only punctuation and spacing may separate a masked reference from the figure. */
const PROJECT_REFERENCE_BOUNDARY_PATTERN = new RegExp(`${PROJECT_REFERENCE_MASK_GLYPH}[\\p{P}\\s]*$`, 'u');

const MASK_RUN_PATTERN = new RegExp(`${PROJECT_REFERENCE_MASK_GLYPH}+`, 'gu');

/** Stands in for a masked reference: never a connector, hedge or copula. */
const REFERENCE_WORD = 'zzreference';

/** The first word right after the unit, with whitespace before it and no punctuation between. */
const FOLLOWING_WORD_PATTERN = /^\s+([\p{L}]+)/u;

/** "60% more or less" is an idiom for "about 60%", not a comparative. */
const MORE_OR_LESS_PATTERN = /^\s+or\s+(?:less|more)\b/iu;

const COMPARATIVE_SUFFIXES: ReadonlySet<string> = new Set([...QUIETER_SUFFIXES, ...LOUDER_SUFFIXES]);

/**
 * Whether a quieter or louder word follows the unit directly ("5% quieter"). That states a
 * change whatever precedes the figure, so it wins over any landing.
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

const HEDGE_WORD_SEQUENCES: readonly (readonly string[])[] = LANDING_HEDGE_PHRASES.map((phrase) =>
    phrase.split(' ')
).toSorted((left, right) => right.length - left.length);

function endsWithWords(words: readonly string[], phrase: readonly string[]): boolean {
    if (phrase.length > words.length) {
        return false;
    }
    const tail = words.slice(words.length - phrase.length);
    return phrase.every((word, position) => tail[position] === word);
}

/**
 * Whether the figure is where the level lands, reached across hedge words or a copula:
 * "to about 60%", "to no more than 60%", "so it is 60%". The connector or copula is what
 * names the landing, so the scope verb does not make the figure a change.
 */
function landsAfterHedge(maskedScope: string, number: PromptNumber): boolean {
    const precedingText = maskedScope.slice(0, number.index);
    if (PROJECT_REFERENCE_BOUNDARY_PATTERN.test(precedingText)) {
        return false;
    }
    // A masked reference ends the walk: its own "to" is not the figure's landing.
    const words = normalizePromptText(precedingText.replaceAll(MASK_RUN_PATTERN, ` ${REFERENCE_WORD} `)).split(' ');
    let dropped = true;
    while (dropped) {
        dropped = false;
        while (words.length > 0 && ARTICLES.has(words[words.length - 1] ?? '')) {
            words.pop();
            dropped = true;
        }
        const hedge = HEDGE_WORD_SEQUENCES.find((sequence) => endsWithWords(words, sequence));
        if (hedge !== undefined) {
            words.length -= hedge.length;
            dropped = true;
        }
    }
    if (ABSOLUTE_CONNECTORS.has(words[words.length - 1] ?? '')) {
        return true;
    }
    return LANDING_COPULAS.some((copula) => endsWithWords(words, copula.split(' ')));
}

/**
 * The first percent figure the scope states as a change ("by 5%", "down 5%", "5% quieter"),
 * or `null` when it states none. A pan figure sharing the scope is not a level and never
 * counts, and a landing reached across hedge words or a copula ("to about 60%", "so it is
 * 60%") is a level, not a change. A quieter or louder word right after the unit ("5% quieter")
 * states a change whatever precedes the figure, so it wins over any landing.
 */
export function findRelativePercentFigure(maskedScope: string): PromptNumber | null {
    for (const number of findPromptNumbers(maskedScope)) {
        const unitEnd = getPercentUnitEnd(maskedScope, number);
        if (unitEnd === null || isPanFigure(maskedScope, number, unitEnd)) {
            continue;
        }
        if (isFollowedByComparative(maskedScope, unitEnd)) {
            return number;
        }
        if (
            !landsAfterHedge(maskedScope, number) &&
            readFigureChange(maskedScope, number, unitEnd).reading === 'change'
        ) {
            return number;
        }
    }
    return null;
}
