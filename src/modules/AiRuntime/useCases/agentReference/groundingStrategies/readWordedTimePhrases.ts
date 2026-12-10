import { readStatedQuantities, type StatedQuantity } from './readStatedQuantities';
import { type TimePhraseSpan } from './requestTimePhrase';

/** A word naming a unit of musical or clock time. */
const TIME_UNIT_WORD =
    /\b(?:bars?|beats?|measures?|downbeats?|seconds?|secs?|milliseconds?|ms|minutes?|mins?|ticks?)\b/giu;

/** "the second" before a noun is an ordinal ("the second chorus"), never a length of time. */
const ORDINAL_SECOND = /^second$/iu;
const ORDINAL_SECOND_OPENER = /\bthe\s+$/iu;

/** A part of a target named by its share of it: "the second half", "halfway". */
const PORTION_PHRASE = /\b(?:first|second|last|other)\s+half\b|\bhalfway\b/giu;

const TIME_UNITS: ReadonlySet<StatedQuantity['unit']> = new Set(['beat', 'bar', 'clock']);

function isRead(quantities: readonly StatedQuantity[], index: number): boolean {
    return quantities.some((quantity) => index >= quantity.extent.start && index < quantity.extent.end);
}

function isOrdinalSecond(text: string, word: RegExpExecArray): boolean {
    return ORDINAL_SECOND.test(word[0]) && ORDINAL_SECOND_OPENER.test(text.slice(0, word.index));
}

function toSpan(match: RegExpExecArray): TimePhraseSpan {
    return { kind: 'unresolved-time', start: match.index, end: match.index + match[0].length };
}

/**
 * Each time the text states that no figure resolves: a count spelled in words ("two bars"), a unit word no
 * quantity reads ("bar five", "the last bar") and a portion of a target ("the second half").
 */
export function readWordedTimePhrases(text: string): TimePhraseSpan[] {
    const quantities = readStatedQuantities(text);
    const spelled = quantities
        .filter((quantity) => quantity.written === 'words' && TIME_UNITS.has(quantity.unit))
        .map((quantity): TimePhraseSpan => ({ kind: 'unresolved-time', ...quantity.extent }));
    const unreadUnitWords = Array.from(text.matchAll(TIME_UNIT_WORD))
        .filter((word) => !isRead(quantities, word.index) && !isOrdinalSecond(text, word))
        .map(toSpan);
    const portions = Array.from(text.matchAll(PORTION_PHRASE), toSpan);
    return [...spelled, ...unreadUnitWords, ...portions];
}
