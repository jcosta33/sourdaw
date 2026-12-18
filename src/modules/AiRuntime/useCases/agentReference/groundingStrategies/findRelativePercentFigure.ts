import { LEVEL_CONTROL_WORDS, TRACK_KIND_NOUNS } from '../protectionObjectForms';

import { findPromptNumbers } from './findPromptNumbers';
import {
    ARTICLES,
    FIGURE_HEDGE_PHRASES,
    LOUDER_RANGE_VERBS,
    LOUDER_SCOPE_PHRASES,
    LOUDER_SUFFIXES,
    QUIETER_RANGE_VERBS,
    QUIETER_SCOPE_PHRASES,
    QUIETER_SUFFIXES,
    RELATIVE_CONNECTORS,
    type PromptNumber,
} from './levelFigureWords';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { normalizePromptText } from './normalizePromptText';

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

/** Stands in for a masked reference: never a connector, hedge or verb. */
const REFERENCE_WORD = 'zzreference';

/** The first word right after the unit, with whitespace before it and no punctuation between. */
const FOLLOWING_WORD_PATTERN = /^\s+([\p{L}]+)/u;

/** "60% more or less" is an idiom for "about 60%", not a comparative. */
const MORE_OR_LESS_PATTERN = /^\s+or\s+(?:less|more)\b/iu;

const COMPARATIVE_SUFFIXES: ReadonlySet<string> = new Set([...QUIETER_SUFFIXES, ...LOUDER_SUFFIXES]);

/** Words that stand for the object a verb acts on. */
const OBJECT_FILLER_WORDS: ReadonlySet<string> = new Set(['s', 'it', 'them']);

function toWordSequences(phrases: readonly string[]): (readonly string[])[] {
    return phrases.map((phrase) => phrase.split(' ')).toSorted((left, right) => right.length - left.length);
}

const HEDGE_SEQUENCES = toWordSequences(FIGURE_HEDGE_PHRASES);

const SCOPE_VERB_SEQUENCES = toWordSequences([
    ...QUIETER_SCOPE_PHRASES,
    ...LOUDER_SCOPE_PHRASES,
    ...QUIETER_RANGE_VERBS,
    ...LOUDER_RANGE_VERBS,
]);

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

/** The words before the figure, each masked reference standing as one word that stops a walk. */
function readWordsBefore(maskedScope: string, number: PromptNumber): string[] {
    const preceding = maskedScope.slice(0, number.index).replaceAll(MASK_RUN_PATTERN, ` ${REFERENCE_WORD} `);
    return normalizePromptText(preceding).split(' ');
}

/** How many trailing words are an article or a hedge on the amount, `0` when none. */
function getQualifierLength(words: readonly string[]): number {
    if (ARTICLES.has(words[words.length - 1] ?? '')) {
        return 1;
    }
    return HEDGE_SEQUENCES.find((sequence) => endsWithWords(words, sequence))?.length ?? 0;
}

/** Whether a relative connector ("by", "down", "up") leads to the figure across qualifiers. */
function followsRelativeConnector(maskedScope: string, number: PromptNumber): boolean {
    if (PROJECT_REFERENCE_BOUNDARY_PATTERN.test(maskedScope.slice(0, number.index))) {
        return false;
    }
    const words = readWordsBefore(maskedScope, number);
    let drop = getQualifierLength(words);
    while (drop > 0) {
        words.length -= drop;
        drop = getQualifierLength(words);
    }
    return RELATIVE_CONNECTORS.has(words[words.length - 1] ?? '');
}

/** How many trailing words only name the object a verb acts on (one masked reference at most). */
function getObjectLength(words: readonly string[], referenceAllowed: boolean): number {
    const qualifierLength = getQualifierLength(words);
    if (qualifierLength > 0) {
        return qualifierLength;
    }
    const last = words[words.length - 1] ?? '';
    if (LEVEL_CONTROL_WORDS.includes(last) || TRACK_KIND_NOUNS.has(last) || OBJECT_FILLER_WORDS.has(last)) {
        return 1;
    }
    if (last === REFERENCE_WORD && referenceAllowed) {
        return 1;
    }
    return 0;
}

/** Whether a scope verb acts directly on the figure: "lower Vocals 5%", "turn down Vocals 5%". */
function isActedOnByScopeVerb(maskedScope: string, number: PromptNumber): boolean {
    const words = readWordsBefore(maskedScope, number);
    let referenceAllowed = true;
    let drop = getObjectLength(words, referenceAllowed);
    while (drop > 0) {
        if (words[words.length - 1] === REFERENCE_WORD) {
            referenceAllowed = false;
        }
        words.length -= drop;
        drop = getObjectLength(words, referenceAllowed);
    }
    return SCOPE_VERB_SEQUENCES.some((sequence) => endsWithWords(words, sequence)) || endsOnVerbParticle(words);
}

/**
 * "bring down Vocals 5%", "pull up Pad 5%": a particle before the object moves the level just as
 * one after it does, whichever verb carries it. "by" is a connector, not a particle, and is read
 * only directly before the figure.
 */
function endsOnVerbParticle(words: readonly string[]): boolean {
    const last = words[words.length - 1] ?? '';
    return RELATIVE_CONNECTORS.has(last) && last !== 'by';
}

function statesChange(maskedScope: string, number: PromptNumber, unitEnd: number): boolean {
    return (
        isFollowedByComparative(maskedScope, unitEnd) ||
        number.raw.startsWith('+') ||
        followsRelativeConnector(maskedScope, number) ||
        isActedOnByScopeVerb(maskedScope, number)
    );
}

/**
 * The first percent figure the scope states as a change, or `null` when it states none.
 *
 * A change is stated by a closed grammar and nothing else: a quieter or louder word right after
 * the unit ("5% quieter"), a leading `+`, a relative connector before the figure ("by 5%",
 * "down about 5%"), or a scope verb acting directly on it ("lower Vocals 5%", "turn down the
 * Vocals fader 5%"). Articles, hedges on the amount and, for a verb, the words naming its object
 * may stand between; any other word ("to", "currently", "until") ends the reading. The grammar is
 * closed in the refusal direction, so wording it does not read grounds exactly as it did before,
 * and a pan figure sharing the scope is not a level and never counts.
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
