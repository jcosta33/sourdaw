import { DECIBEL_UNIT_PATTERN, type PromptNumber } from './classifyPromptDecibelFigures';
import { findPromptNumbers } from './findPromptNumbers';
import { parsePromptNumberValue } from './parsePromptNumberValue';

/**
 * What one stated figure measures. A figure right after `beat` or `bar` is where something sits, never
 * how many there are, so it is a position and no count rule reads it. `clock` is a time in seconds,
 * milliseconds or minutes.
 */
export type QuantityUnit =
    'beat' | 'bar' | 'beat-position' | 'bar-position' | 'clock' | 'decibel' | 'percent' | 'other' | 'none';

export type StatedQuantity = {
    /**
     * `null` for a count spelled in words ("two bars") or a figure no single number reads ("1-8"), which states
     * the unit but no value a rule can check.
     */
    value: number | null;
    /** Whether the quantity is written in digits or spelled in words. */
    written: 'figure' | 'words';
    unit: QuantityUnit;
    /** Where the figure starts in the clause. */
    start: number;
    /** The stretch of the clause the quantity reads: its figure and its unit or position word. */
    extent: { start: number; end: number };
};

const UNITS_AFTER_FIGURE: readonly (readonly [QuantityUnit, RegExp])[] = [
    ['beat', /^[-\s]*beats?\b/iu],
    ['bar', /^[-\s]*(?:bars?|measures?)\b/iu],
    ['decibel', DECIBEL_UNIT_PATTERN],
    ['percent', /^\s*(?:%|percent\b|per cent\b)/iu],
    ['clock', /^[-\s]*(?:ms|milliseconds?|s|secs?|seconds?|minutes?|mins?)\b/iu],
    ['other', /^\s*(?:hz|khz|hertz|kilohertz|st|semitones?|cents?|octaves?|bpm|x|times)\b|^\s*×/iu],
];

const POSITIONS_BEFORE_FIGURE: readonly (readonly [QuantityUnit, RegExp])[] = [
    ['beat-position', /\bbeats?\s*$/iu],
    ['bar-position', /\b(?:bars?|measures?)\s*$/iu],
];

const SPELLED_COUNT = /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/giu;

/** A figure written inside a word ("Take2") names something; it is no quantity. */
function isInsideWord(text: string, number: PromptNumber): boolean {
    return /\p{L}$/u.test(text.slice(0, number.index));
}

/** The unit written right after a figure and where that unit word ends, or null when none is. */
function readUnitAfter(text: string, end: number): { unit: QuantityUnit; end: number } | null {
    const suffix = text.slice(end);
    for (const [unit, pattern] of UNITS_AFTER_FIGURE) {
        const match = pattern.exec(suffix);
        if (match) {
            return { unit, end: end + match[0].length };
        }
    }
    return null;
}

/**
 * The position word standing right before a figure, in text no earlier figure's unit word took, and where
 * that word starts, or null when none does.
 */
function readPositionBefore(text: string, from: number, start: number): { unit: QuantityUnit; start: number } | null {
    const prefix = text.slice(from, start);
    for (const [unit, pattern] of POSITIONS_BEFORE_FIGURE) {
        const match = pattern.exec(prefix);
        if (match) {
            return { unit, start: from + match.index };
        }
    }
    return null;
}

function readFigureValue(raw: string): number | null {
    return parsePromptNumberValue(raw.endsWith('%') ? raw.slice(0, -1) : raw);
}

/**
 * The figure's quantity and where the text it read ends. A position word before the figure wins over a unit
 * after it ("bar 3 beat 2" is a bar and a beat position), unless that word is an earlier figure's unit
 * ("2 bars 4 beats" is two counts).
 */
function readFigureQuantity(
    text: string,
    number: PromptNumber,
    from: number
): { quantity: StatedQuantity; end: number } {
    const value = readFigureValue(number.raw);
    const start = number.index;
    if (number.raw.endsWith('%')) {
        return {
            quantity: { value, unit: 'percent', written: 'figure', start, extent: { start, end: number.end } },
            end: number.end,
        };
    }
    const position = readPositionBefore(text, from, start);
    if (position !== null) {
        const extent = { start: position.start, end: number.end };
        return { quantity: { value, unit: position.unit, written: 'figure', start, extent }, end: number.end };
    }
    const after = readUnitAfter(text, number.end);
    const end = after?.end ?? number.end;
    return {
        quantity: { value, unit: after?.unit ?? 'none', written: 'figure', start, extent: { start, end } },
        end,
    };
}

function readFigureQuantities(text: string): StatedQuantity[] {
    const quantities: StatedQuantity[] = [];
    let readUpTo = 0;
    for (const number of findPromptNumbers(text).filter((candidate) => !isInsideWord(text, candidate))) {
        const read = readFigureQuantity(text, number, readUpTo);
        quantities.push(read.quantity);
        readUpTo = read.end;
    }
    return quantities;
}

function readSpelledQuantity(text: string, match: RegExpExecArray): StatedQuantity | null {
    const after = readUnitAfter(text, match.index + match[0].length);
    if (after === null) {
        return null;
    }
    return {
        value: null,
        unit: after.unit,
        written: 'words',
        start: match.index,
        extent: { start: match.index, end: after.end },
    };
}

/** Every quantity one clause states, in the order it states them, each with the unit it is stated in. */
export function readStatedQuantities(text: string): StatedQuantity[] {
    const figures = readFigureQuantities(text);
    const spelled = [...text.matchAll(SPELLED_COUNT)].flatMap((match) => readSpelledQuantity(text, match) ?? []);
    return [...figures, ...spelled].sort((left, right) => left.start - right.start);
}
