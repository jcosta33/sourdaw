import { DECIBEL_UNIT_PATTERN, type PromptNumber } from './classifyPromptDecibelFigures';
import { findPromptNumbers } from './findPromptNumbers';
import { parsePromptNumberValue } from './parsePromptNumberValue';

/**
 * What one stated figure measures. A figure right after `beat` or `bar` is where something sits, never
 * how long it lasts, so it is a position and no length rule reads it.
 */
export type QuantityUnit = 'beat' | 'bar' | 'beat-position' | 'bar-position' | 'decibel' | 'percent' | 'other' | 'none';

export type ClauseSpan = { start: number; end: number };

export type StatedQuantity = {
    /** `null` for a count spelled in words ("two bars"), which states the unit but no figure a rule can check. */
    value: number | null;
    unit: QuantityUnit;
    /** The figure and the unit words after it, as the clause writes them ("2 bars"). */
    span: ClauseSpan;
    /** The figure alone. */
    figure: ClauseSpan;
    /** Whether the request words it as how long something lasts: "2 beats long", "for 2 beats", "lasting 2 bars". */
    boundAsLength: boolean;
};

const UNITS_AFTER_FIGURE: readonly (readonly [QuantityUnit, RegExp])[] = [
    ['beat', /^[-\s]*beats?\b/iu],
    ['bar', /^[-\s]*(?:bars?|measures?)\b/iu],
    ['decibel', DECIBEL_UNIT_PATTERN],
    ['percent', /^\s*(?:%|percent\b|per cent\b)/iu],
    [
        'other',
        /^\s*(?:hz|khz|hertz|kilohertz|ms|milliseconds?|s|secs?|seconds?|minutes?|mins?|st|semitones?|cents?|octaves?|bpm|x|times)\b|^\s*×/iu,
    ],
];

const POSITIONS_BEFORE_FIGURE: readonly (readonly [QuantityUnit, RegExp])[] = [
    ['beat-position', /\bbeat\s*$/iu],
    ['bar-position', /\b(?:bars?|measures?)\s*$/iu],
];

const SPELLED_COUNT = /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/giu;

const LENGTH_SUFFIX = /^\s+(?:long|in length)\b/iu;
const LENGTH_PREFIX = /\b(?:for|lasting|lasts|spanning)\s*$/iu;

/** A figure written inside a word ("sus4", "Take2") names something; it is no quantity. */
function isInsideWord(text: string, number: PromptNumber): boolean {
    return /\p{L}$/u.test(text.slice(0, number.index));
}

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

function readPositionBefore(text: string, start: number): QuantityUnit | null {
    const prefix = text.slice(0, start);
    return POSITIONS_BEFORE_FIGURE.find(([, pattern]) => pattern.test(prefix))?.[0] ?? null;
}

function isBoundAsLength(text: string, unit: QuantityUnit, span: ClauseSpan): boolean {
    if (unit !== 'beat' && unit !== 'bar') {
        return false;
    }
    return LENGTH_SUFFIX.test(text.slice(span.end)) || LENGTH_PREFIX.test(text.slice(0, span.start));
}

function readFigureValue(raw: string): number | null {
    return parsePromptNumberValue(raw.endsWith('%') ? raw.slice(0, -1) : raw);
}

function readFigureUnit(text: string, number: PromptNumber): { unit: QuantityUnit; end: number } {
    if (number.raw.endsWith('%')) {
        return { unit: 'percent', end: number.end };
    }
    return (
        readUnitAfter(text, number.end) ?? { unit: readPositionBefore(text, number.index) ?? 'none', end: number.end }
    );
}

function readFigureQuantity(text: string, number: PromptNumber): StatedQuantity {
    const { unit, end } = readFigureUnit(text, number);
    const span = { start: number.index, end };
    return {
        value: readFigureValue(number.raw),
        unit,
        span,
        figure: { start: number.index, end: number.end },
        boundAsLength: isBoundAsLength(text, unit, span),
    };
}

function readSpelledQuantity(text: string, match: RegExpExecArray): StatedQuantity | null {
    const figureEnd = match.index + match[0].length;
    const after = readUnitAfter(text, figureEnd);
    if (after === null) {
        return null;
    }
    const span = { start: match.index, end: after.end };
    return {
        value: null,
        unit: after.unit,
        span,
        figure: { start: match.index, end: figureEnd },
        boundAsLength: isBoundAsLength(text, after.unit, span),
    };
}

/** Every quantity one clause states, in the order it states them, each with the unit it is stated in. */
export function readStatedQuantities(text: string): StatedQuantity[] {
    const figures = findPromptNumbers(text)
        .filter((number) => !isInsideWord(text, number))
        .map((number) => readFigureQuantity(text, number));
    const spelled = [...text.matchAll(SPELLED_COUNT)].flatMap((match) => readSpelledQuantity(text, match) ?? []);
    return [...figures, ...spelled].sort((left, right) => left.span.start - right.span.start);
}
