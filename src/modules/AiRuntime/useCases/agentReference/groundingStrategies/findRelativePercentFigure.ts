import { findConnectorBoundNumber } from './findConnectorBoundNumber';
import { findPromptNumbers } from './findPromptNumbers';
import { getPercentUnitEnd } from './getPercentUnitEnd';
import {
    ABSOLUTE_CONNECTORS,
    LEVEL_LANDING_PHRASES,
    LOUDER_RANGE_VERBS,
    LOUDER_SCOPE_PHRASES,
    LOUDER_SUFFIXES,
    PERCENT_CHANGE_WORDS,
    PERCENT_PARTICLE_VERB_PHRASES,
    QUALIFIED_CHANGE_PHRASES,
    QUIETER_RANGE_VERBS,
    QUIETER_SCOPE_PHRASES,
    QUIETER_SUFFIXES,
    RANGE_JOIN_DIRECTION_WORDS,
    REACH_HEDGE_WORDS,
    REACH_OBJECT_WORDS,
    RELATIVE_CONNECTORS,
    SOURCE_CONNECTORS,
    type PromptNumber,
} from './levelFigureWords';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';

const PAN_SIDE_BEFORE_PATTERN = /\b(?:left|right)\s*$/iu;

const PAN_SIDE_AFTER_PATTERN = /^\s*(?:left|right)\b/iu;

/** Between a figure and the figure that ends its range: optional "down" or "up", then "to". */
const RANGE_JOIN_PATTERN = new RegExp(`^\\s*(?:(?:${RANGE_JOIN_DIRECTION_WORDS.join('|')})\\s+)?to\\s+$`, 'iu');

/** "pan it 20% left" and "pan Drums left 20%" place a pan, which is not a level. */
function isPanFigure(maskedScope: string, number: PromptNumber, unitEnd: number): boolean {
    return (
        PAN_SIDE_BEFORE_PATTERN.test(maskedScope.slice(0, number.index)) ||
        PAN_SIDE_AFTER_PATTERN.test(maskedScope.slice(unitEnd))
    );
}

const MASK_RUN_PATTERN = new RegExp(`${PROJECT_REFERENCE_MASK_GLYPH}+`, 'gu');

/** Stands in for a masked reference: an object word, never a change word. */
const REFERENCE_WORD = 'zzreference';

/** A word, or one punctuation mark: punctuation stops a change word's reach. */
const TOKEN_PATTERN = /[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu;

/** The first word right after the unit, with whitespace before it and no punctuation between. */
const FOLLOWING_WORD_PATTERN = /^\s+([\p{L}]+)/u;

/** "60% more or less" is an idiom for "about 60%", not a comparative. */
const MORE_OR_LESS_PATTERN = /^\s+or\s+(?:less|more)\b/iu;

const COMPARATIVE_SUFFIXES: ReadonlySet<string> = new Set([...QUIETER_SUFFIXES, ...LOUDER_SUFFIXES]);

/**
 * Non-comparative words right after the unit that mark the figure as a change ("5% down",
 * "10% extra level", "5% cut").
 */
const AFTER_UNIT_CHANGE_WORDS: ReadonlySet<string> = new Set([
    'down',
    'up',
    'extra',
    'additional',
    'further',
    'off',
    'cut',
    'boost',
    'drop',
    'reduction',
    'decrease',
    'increase',
]);

/**
 * After-unit change words that can also open a landing description ("to 60% up front",
 * "to roughly 60% cut through the mix"). Unambiguous change words ("down", "extra", "cut" after
 * a relative hedge) stay changes even after a landing connector.
 */
const LANDING_SENSITIVE_AFTER_UNIT_WORDS: ReadonlySet<string> = new Set(['up', 'cut']);

/** Relative hedges that must not let a preceding landing connector suppress an after-unit change. */
const RELATIVE_HEDGE_WORDS: ReadonlySet<string> = new Set(['additional', 'another', 'further', 'extra']);

/** Approximation hedges that may stand between a landing connector or "to" and its figure. */
const LANDING_HEDGE_WORDS: ReadonlySet<string> = new Set(
    Array.from(REACH_HEDGE_WORDS).filter((word) => !RELATIVE_HEDGE_WORDS.has(word))
);

/** Hedges allowed between "to" and a numeric percent target ("to no more than 60%", "to near 60%"). */
const TO_TARGET_HEDGE_WORDS: ReadonlySet<string> = new Set([
    ...LANDING_HEDGE_WORDS,
    'no',
    'more',
    'less',
    'than',
    'at',
    'most',
    'least',
    'somewhere',
    'near',
    'close',
    'to',
    'under',
    'over',
]);

/** Leading "to" introducing a potential destination target after "down" or "up". */
const TO_CONNECTOR_PATTERN = /^\s+to\b/iu;

/** Connectors that bind the figure as a landing or starting level rather than a change. */
const LANDING_GOVERNORS: ReadonlySet<string> = new Set([
    ...ABSOLUTE_CONNECTORS,
    ...SOURCE_CONNECTORS,
    'toward',
    'towards',
    'near',
    'nearer',
    'approaching',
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
    ...PERCENT_PARTICLE_VERB_PHRASES,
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

/**
 * Whether a landing or source connector ("to", "at", "from", "toward", "end up") governs the
 * figure across approximation hedge words only.
 */
function isGovernedByLanding(maskedScope: string, number: PromptNumber): boolean {
    const tokens = readTokensBefore(maskedScope, number);
    for (let index = tokens.length - 1; index >= 0; index -= 1) {
        if (endsOnLandingPhrase(tokens, index)) {
            return true;
        }
        const token = tokens[index] ?? '';
        if (LANDING_GOVERNORS.has(token)) {
            return true;
        }
        if (!LANDING_HEDGE_WORDS.has(token)) {
            return false;
        }
    }
    return false;
}

/**
 * Whether the text after "down" or "up" introduces a percent destination ("80% down to 60%",
 * "80% down to no more than 60%") rather than a purpose clause or non-percent target ("5% down to
 * make room", "5% down to 4 bars").
 */
function isFollowedByToPercent(maskedScope: string, afterWordStart: number): boolean {
    const toMatch = TO_CONNECTOR_PATTERN.exec(maskedScope.slice(afterWordStart));
    if (toMatch === null) {
        return false;
    }
    const afterTo = afterWordStart + toMatch[0].length;
    const nextNumber = findPromptNumbers(maskedScope).find((candidate) => candidate.index >= afterTo);
    if (nextNumber === undefined || getPercentUnitEnd(maskedScope, nextNumber) === null) {
        return false;
    }
    const gap = maskedScope.slice(afterTo, nextNumber.index).trim();
    if (gap === '') {
        return true;
    }
    return gap
        .toLowerCase()
        .split(/\s+/u)
        .every((token) => TO_TARGET_HEDGE_WORDS.has(token));
}

/**
 * Whether the words after a candidate change word form a non-delta continuation: a percent
 * destination ("down to <percent>", "up to <percent>") or a mixing placement idiom
 * ("up front"/"up-front", "up in the mix", "cut through"/"cut-through").
 */
function isNonDeltaContinuation(maskedScope: string, word: string, afterWordStart: number): boolean {
    if ((word === 'down' || word === 'up') && isFollowedByToPercent(maskedScope, afterWordStart)) {
        return true;
    }
    const afterWord = maskedScope.slice(afterWordStart);
    if (word === 'up' && /^(?:[\s-]+front|\s+in\s+the\s+mix)\b/iu.test(afterWord)) {
        return true;
    }
    return word === 'cut' && /^[\s-]+through\b/iu.test(afterWord);
}

/**
 * Whether a non-comparative change word follows the unit directly ("5% down", "10% extra").
 * Landing-sensitive words ("up", "cut") yield when governed by a landing or source connector
 * across approximation hedges only ("to roughly 60% cut through the mix", "to about 60% up in
 * the mix"), and non-delta phrasal continuations are excluded.
 */
function isFollowedByChangeWord(maskedScope: string, number: PromptNumber, unitEnd: number): boolean {
    const match = FOLLOWING_WORD_PATTERN.exec(maskedScope.slice(unitEnd));
    if (match === null) {
        return false;
    }
    const word = (match[1] ?? '').toLowerCase();
    if (!AFTER_UNIT_CHANGE_WORDS.has(word)) {
        return false;
    }
    if (LANDING_SENSITIVE_AFTER_UNIT_WORDS.has(word) && isGovernedByLanding(maskedScope, number)) {
        return false;
    }
    return !isNonDeltaContinuation(maskedScope, word, unitEnd + match[0].length);
}

/** A typographic apostrophe reads as the straight one. */
const SMART_APOSTROPHE_PATTERN = /[\u2018\u2019]/gu;

/**
 * The words and punctuation marks before the figure, lowercase, each masked reference standing as
 * one word. A punctuation mark is a token of its own.
 */
function readTokensBefore(maskedScope: string, number: PromptNumber): string[] {
    const preceding = maskedScope
        .slice(0, number.index)
        .replaceAll(MASK_RUN_PATTERN, ` ${REFERENCE_WORD} `)
        .replaceAll(SMART_APOSTROPHE_PATTERN, "'");
    return preceding.toLowerCase().match(TOKEN_PATTERN) ?? [];
}

/**
 * How far the change word that the tokens up to and including `end` close on reaches: `wide` for
 * a scope phrase, an inflected change word or a qualified phrase, which may reach across object
 * words; `narrow` for a bare connector or sign word ("by", "down", "up", "minus", "plus"), which
 * reaches across hedge words only; `null` when they close on no change word.
 */
function readReachEndingAt(tokens: readonly string[], end: number): 'narrow' | 'wide' | null {
    const upToToken = tokens.slice(0, end + 1);
    const token = tokens[end] ?? '';
    if (
        PERCENT_CHANGE_WORDS.has(token) ||
        SCOPE_VERB_SEQUENCES.some((sequence) => endsWithWords(upToToken, sequence)) ||
        QUALIFIED_CHANGE_SEQUENCES.some((sequence) => endsWithWords(upToToken, sequence))
    ) {
        return 'wide';
    }
    return RELATIVE_CONNECTORS.has(token) || SIGN_WORDS.has(token) ? 'narrow' : null;
}

/** Whether the tokens up to and including `end` close on a phrase that lands the figure after it. */
function endsOnLandingPhrase(tokens: readonly string[], end: number): boolean {
    const upToToken = tokens.slice(0, end + 1);
    return LANDING_PHRASE_SEQUENCES.some((sequence) => endsWithWords(upToToken, sequence));
}

/**
 * What a token between a change word and its figure is: an object word (the apostrophe, the masked
 * reference, or a destination "to" that names a masked reference), a hedge word, or anything else,
 * which stops the reach.
 */
function readGapToken(tokens: readonly string[], index: number): 'hedge' | 'object' | 'stop' {
    const token = tokens[index] ?? '';
    const isDestination = token === 'to' && tokens[index + 1] === REFERENCE_WORD;
    if (token === "'" || token === REFERENCE_WORD || isDestination || REACH_OBJECT_WORDS.has(token)) {
        return 'object';
    }
    return REACH_HEDGE_WORDS.has(token) ? 'hedge' : 'stop';
}

/**
 * The reach of the change word that governs the figure: walking back from it, a change word is
 * reached with nothing between but words of the closed gap sets. Any other word or punctuation
 * mark ends the reach, and so does a landing phrase. A narrow change word is reached across hedge
 * words only. `null` when no change word governs the figure.
 */
function readGoverningReach(maskedScope: string, number: PromptNumber): 'narrow' | 'wide' | null {
    const tokens = readTokensBefore(maskedScope, number);
    let crossedObject = false;
    for (let index = tokens.length - 1; index >= 0; index -= 1) {
        if (endsOnLandingPhrase(tokens, index)) {
            return null;
        }
        const reach = readReachEndingAt(tokens, index);
        if (reach !== null) {
            return reach === 'wide' || !crossedObject ? reach : null;
        }
        const gap = readGapToken(tokens, index);
        if (gap === 'stop') {
            return null;
        }
        crossedObject ||= gap === 'object';
    }
    return null;
}

function isGovernedByChangeWord(maskedScope: string, number: PromptNumber): boolean {
    return readGoverningReach(maskedScope, number) !== null;
}

/**
 * Whether a figure opens a range: a narrow change word reaches it with or without a percent unit
 * ("by 3 to 5%", "by 5% to 10%"), and any change word reaches it without one ("lower Vocals 3 to
 * 5%"). A wide-governed figure with a percent unit is where a move starts ("80% to 60%") and
 * opens none.
 */
function opensRange(maskedScope: string, figure: PromptNumber, unitEnd: number | null): boolean {
    const reach = readGoverningReach(maskedScope, figure);
    return reach === 'narrow' || (reach === 'wide' && unitEnd === null);
}

/**
 * Whether the figure ends a range: "by 3 to 5%", "by 5% to 10%", "by 5 up to 10%" and "lower
 * Vocals 3 to 5%" state a change from the first figure to the last, so the last is part of it.
 */
function isRangeEnd(maskedScope: string, number: PromptNumber): boolean {
    const previous = findPromptNumbers(maskedScope).findLast((candidate) => candidate.end <= number.index);
    if (previous === undefined) {
        return false;
    }
    const previousUnitEnd = getPercentUnitEnd(maskedScope, previous);
    if (!opensRange(maskedScope, previous, previousUnitEnd)) {
        return false;
    }
    return RANGE_JOIN_PATTERN.test(maskedScope.slice(previousUnitEnd ?? previous.end, number.index));
}

function statesChange(maskedScope: string, number: PromptNumber, unitEnd: number): boolean {
    return (
        isFollowedByComparative(maskedScope, unitEnd) ||
        isFollowedByChangeWord(maskedScope, number, unitEnd) ||
        number.raw.startsWith('+') ||
        isGovernedByChangeWord(maskedScope, number) ||
        isRangeEnd(maskedScope, number)
    );
}

/** The span of the continuation member the figure belongs to: the whole scope when it has none. */
function getClauseSpan(
    length: number,
    continuationStarts: readonly number[] | undefined,
    index: number
): { start: number; end: number } {
    if (continuationStarts === undefined) {
        return { start: 0, end: length };
    }
    const nextStart = continuationStarts.find((start) => start > index);
    const start = continuationStarts.findLast((candidate) => candidate <= index) ?? 0;
    return { start, end: nextStart ?? length };
}

/**
 * Whether a figure a narrow change word governs stands before the bound figure in the same
 * continuation member, with or without a unit. A change another member states does not suppress
 * this landing.
 */
function hasNarrowGovernedFigureBefore(
    maskedScope: string,
    bound: PromptNumber,
    continuationStarts: readonly number[] | undefined
): boolean {
    const { start, end } = getClauseSpan(maskedScope.length, continuationStarts, bound.index);
    return findPromptNumbers(maskedScope).some(
        (number) =>
            number.index >= start &&
            number.index < end &&
            number.index < bound.index &&
            readGoverningReach(maskedScope, number) === 'narrow'
    );
}

/**
 * Whether the scope already states a percent landing: the figure main's own connector binder
 * picks is a percent that is neither a change nor a pan. Main validates a linear level against
 * that figure and rejects any other value, so the figures beside it need no refusal of their own.
 * Yielding for any figure the binder does not pick would leave main validating the change, and so
 * would yielding when a narrow change word reaches a figure that stands before the landing.
 */
function statesPercentLanding(maskedScope: string, continuationStarts: readonly number[] | undefined): boolean {
    const bound = findConnectorBoundNumber(maskedScope, findPromptNumbers(maskedScope));
    if (bound === null || hasNarrowGovernedFigureBefore(maskedScope, bound, continuationStarts)) {
        return false;
    }
    const unitEnd = getPercentUnitEnd(maskedScope, bound);
    return unitEnd !== null && !isPanFigure(maskedScope, bound, unitEnd) && !statesChange(maskedScope, bound, unitEnd);
}

/**
 * Whether the percent figure states a level change. A figure a change word governs does, and so
 * does the end of a range one opens ("by 3 to 5% right now"), even with a side word after it;
 * any other figure counts only when it is no pan.
 */
function statesLevelChange(maskedScope: string, number: PromptNumber, unitEnd: number): boolean {
    if (isGovernedByChangeWord(maskedScope, number) || isRangeEnd(maskedScope, number)) {
        return true;
    }
    return !isPanFigure(maskedScope, number, unitEnd) && statesChange(maskedScope, number, unitEnd);
}

/**
 * The first percent figure the scope states as a change, or `null` when it states none.
 *
 * A change word governs a figure only across a closed gap: walking back from the figure, a scope
 * verb, an inflected change word ("lowered", "dropped", "reduction") or a qualified phrase is
 * reached across object and hedge words, and a bare connector ("by", "down", "up") or
 * "minus"/"plus" across hedge words only. Any other word or any punctuation mark ends the reach,
 * and so does a landing phrase ("end up", "set up"). A figure outside the reach falls back to the
 * plain reading, which treats it as the level. A quieter or louder word right after the unit
 * ("5% quieter"), a non-comparative change word right after the unit ("5% down", "10% extra",
 * with "up" and "cut" yielding when a landing or source connector governs the figure across
 * approximation hedges), or a leading `+`, states a change on its own, and a pan figure sharing
 * the scope is not a level and never counts. A scope that already states a percent landing ("lower
 * Vocals 80% to 60%", "set Vocals to 60% (20% lower)") yields `null`, since the landing is the
 * level the request asks for.
 */
export function findRelativePercentFigure(
    maskedScope: string,
    continuationStarts?: readonly number[]
): PromptNumber | null {
    if (statesPercentLanding(maskedScope, continuationStarts)) {
        return null;
    }
    for (const number of findPromptNumbers(maskedScope)) {
        const unitEnd = getPercentUnitEnd(maskedScope, number);
        if (unitEnd !== null && statesLevelChange(maskedScope, number, unitEnd)) {
            return number;
        }
    }
    return null;
}
