import { readStatedQuantities, type QuantityUnit, type StatedQuantity } from './readStatedQuantities';
import { type TimePhraseKind, type TimePhraseSpan } from './requestTimePhrase';

type PositionKind = Extract<TimePhraseKind, 'beat-position' | 'bar-position'>;

const COUNT_KINDS: Partial<Record<QuantityUnit, TimePhraseKind>> = {
    beat: 'beat-count',
    bar: 'bar-count',
    clock: 'clock-time',
};

const RANGE_KINDS: Readonly<Record<PositionKind, TimePhraseKind>> = {
    'beat-position': 'beat-range',
    'bar-position': 'bar-range',
};

/** What joins a position to the figure that ends its range: "bars 1 to 8", "bar 5 through bar 8". */
const RANGE_JOIN = /^\S+?\s*(?:to|through|thru|until|till|-|–)\s*(?:(?:bars?|beats?|measures?)\s*)?$/iu;

/** One figure written as a run: "bars 1-8". */
const DASHED_RANGE = /^\d+(?:\.\d+)?\s*[-–]\s*\d/u;

/** What lists a further figure after a bar or beat phrase, so it reads in that unit: "bars 5 to 8 and 12 to 16". */
const CONTINUATION_JOIN = /^\s*(?:,|&|and|or)(?:\s*(?:and|or))?\s*$/iu;

/** A whole number standing alone, never part of a clock time, a decimal or a fraction ("1:30", "2.5", "3/4"). */
const WHOLE_NUMBER = /^\d+(?!\s*[:/]|[.,]\d|\d)/u;

const POSITION_OF_PHRASE: Partial<Record<TimePhraseKind, PositionKind>> = {
    'beat-position': 'beat-position',
    'beat-range': 'beat-position',
    'bar-position': 'bar-position',
    'bar-range': 'bar-position',
};

function readPosition(quantity: StatedQuantity): PositionKind | null {
    return quantity.unit === 'beat-position' || quantity.unit === 'bar-position' ? quantity.unit : null;
}

/** The unit a unitless whole number takes from the bar or beat phrase it continues, or null when it continues none. */
function readContinuedPosition(
    text: string,
    figure: StatedQuantity,
    previous: TimePhraseSpan | undefined
): PositionKind | null {
    if (figure.unit !== 'none' || previous === undefined || !WHOLE_NUMBER.test(text.slice(figure.start))) {
        return null;
    }
    const position = POSITION_OF_PHRASE[previous.kind];
    if (position === undefined || !CONTINUATION_JOIN.test(text.slice(previous.end, figure.start))) {
        return null;
    }
    return position;
}

/** Whether `end` closes the range `start` opens: joined by a range word, in the same unit or none. */
function closesRange(text: string, start: StatedQuantity, end: StatedQuantity, position: PositionKind): boolean {
    if (!RANGE_JOIN.test(text.slice(start.start, end.start))) {
        return false;
    }
    return end.unit === 'none' || readPosition(end) === position;
}

/**
 * The phrase one figure opens: a count, a position, or a range whose end is the next figure. A unitless whole
 * number listed after a bar or beat phrase reads in that phrase's unit.
 */
function readFigurePhrase(
    text: string,
    figure: StatedQuantity,
    next: StatedQuantity | undefined,
    previous: TimePhraseSpan | undefined
): TimePhraseSpan[] {
    const count = COUNT_KINDS[figure.unit];
    if (count !== undefined) {
        return [{ kind: count, ...figure.extent }];
    }
    const position = readPosition(figure) ?? readContinuedPosition(text, figure, previous);
    if (position === null) {
        return [];
    }
    if (DASHED_RANGE.test(text.slice(figure.start))) {
        return [{ kind: RANGE_KINDS[position], ...figure.extent }];
    }
    if (next !== undefined && closesRange(text, figure, next, position)) {
        return [{ kind: RANGE_KINDS[position], start: figure.extent.start, end: next.extent.end }];
    }
    return [{ kind: position, ...figure.extent }];
}

/** Each count, position and range the text's figures state, a range's end read with its start. */
export function readFigureTimePhrases(text: string): TimePhraseSpan[] {
    const figures = readStatedQuantities(text).filter((quantity) => quantity.written === 'figure');
    const phrases: TimePhraseSpan[] = [];
    for (const [index, figure] of figures.entries()) {
        const previous = phrases.at(-1);
        if (figure.start < (previous?.end ?? 0)) {
            continue;
        }
        phrases.push(...readFigurePhrase(text, figure, figures[index + 1], previous));
    }
    return phrases;
}
