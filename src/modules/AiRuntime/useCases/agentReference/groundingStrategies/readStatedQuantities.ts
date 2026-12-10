import { DECIBEL_UNIT_PATTERN, type PromptNumber } from './classifyPromptDecibelFigures';
import { findPromptNumbers } from './findPromptNumbers';
import { parsePromptNumberValue } from './parsePromptNumberValue';

/**
 * What one stated figure measures. A figure right after `beat` or `bar` is where something sits, never
 * how many there are, so it is a position and no count rule reads it.
 */
export type QuantityUnit = 'beat' | 'bar' | 'beat-position' | 'bar-position' | 'decibel' | 'percent' | 'other' | 'none';

export type StatedQuantity = {
    /** `null` for a count spelled in words ("two bars"), which states the unit but no figure a rule can check. */
    value: number | null;
    unit: QuantityUnit;
    /** Where the figure starts in the clause. */
    start: number;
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

/** A figure written inside a word ("Take2") names something; it is no quantity. */
function isInsideWord(text: string, number: PromptNumber): boolean {
    return /\p{L}$/u.test(text.slice(0, number.index));
}

function readUnitAfter(text: string, end: number): QuantityUnit | null {
    const suffix = text.slice(end);
    return UNITS_AFTER_FIGURE.find(([, pattern]) => pattern.test(suffix))?.[0] ?? null;
}

function readPositionBefore(text: string, start: number): QuantityUnit | null {
    const prefix = text.slice(0, start);
    return POSITIONS_BEFORE_FIGURE.find(([, pattern]) => pattern.test(prefix))?.[0] ?? null;
}

function readFigureValue(raw: string): number | null {
    return parsePromptNumberValue(raw.endsWith('%') ? raw.slice(0, -1) : raw);
}

function readFigureUnit(text: string, number: PromptNumber): QuantityUnit {
    if (number.raw.endsWith('%')) {
        return 'percent';
    }
    return readUnitAfter(text, number.end) ?? readPositionBefore(text, number.index) ?? 'none';
}

function readFigureQuantity(text: string, number: PromptNumber): StatedQuantity {
    return { value: readFigureValue(number.raw), unit: readFigureUnit(text, number), start: number.index };
}

function readSpelledQuantity(text: string, match: RegExpExecArray): StatedQuantity | null {
    const unit = readUnitAfter(text, match.index + match[0].length);
    if (unit === null) {
        return null;
    }
    return { value: null, unit, start: match.index };
}

/** Every quantity one clause states, in the order it states them, each with the unit it is stated in. */
export function readStatedQuantities(text: string): StatedQuantity[] {
    const figures = findPromptNumbers(text)
        .filter((number) => !isInsideWord(text, number))
        .map((number) => readFigureQuantity(text, number));
    const spelled = [...text.matchAll(SPELLED_COUNT)].flatMap((match) => readSpelledQuantity(text, match) ?? []);
    return [...figures, ...spelled].sort((left, right) => left.start - right.start);
}
