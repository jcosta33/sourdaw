import { type PromptNumber } from './levelFigureWords';
import { parsePromptNumberValue } from './parsePromptNumberValue';
import { readFigureChange } from './readFigureChange';

export {
    ABSOLUTE_CONNECTORS,
    ARTICLES,
    LEVEL_DIRECTION_WORDS,
    LOUDER_SCOPE_PHRASES,
    QUIETER_SCOPE_PHRASES,
    SOURCE_CONNECTORS,
} from './levelFigureWords';
export type { PromptNumber } from './levelFigureWords';

/**
 * How a request stated one decibel figure.
 *
 * `unstated` is a real answer, not a failure: "Vocals 3 dB" names a decibel
 * figure without saying whether it is where the level should land or how far it
 * should move, and those are different writes. It grounds neither form, and it
 * still counts as decibel evidence — a linear amplitude is not what that
 * request asked for either.
 */
export type PromptDecibelForm = 'absolute' | 'relative' | 'unstated';

export type PromptDecibelFigure = {
    /** The figure the request states, signed for a relative change; `null` when the form is unstated. */
    db: number | null;
    form: PromptDecibelForm;
    /** Where the figure starts in the scope it was read from. */
    index: number;
};

/** `dB`, `db`, `d b`, immediately after the number. */
export const DECIBEL_UNIT_PATTERN = /^\s*d\s?b\b/iu;

function classifyFigure(maskedScope: string, number: PromptNumber, unitEnd: number): PromptDecibelFigure {
    const db = parsePromptNumberValue(number.raw);
    const { index } = number;
    if (db === null) {
        return { db: null, form: 'unstated', index };
    }
    const change = readFigureChange(maskedScope, number, unitEnd);
    if (change.reading === 'source') {
        return { db: null, form: 'unstated', index };
    }
    if (change.reading === 'absolute') {
        return { db, form: 'absolute', index };
    }
    if (change.reading === 'change') {
        if (change.sign === null) {
            return { db: null, form: 'unstated', index };
        }
        return { db: change.sign * Math.abs(db), form: 'relative', index };
    }
    // An unsigned figure with no cue says neither; a negative one can only be
    // a level, since a control below the floor has nowhere to move down to.
    if (number.raw.startsWith('-')) {
        return { db, form: 'absolute', index };
    }
    return { db: null, form: 'unstated', index };
}

/**
 * Every decibel figure one action scope states, in the order the request states
 * them.
 *
 * A level in decibels is two different requests wearing the same number: "to
 * -6 dB" names where the fader lands, "down 6 dB" names how far it moves, and
 * the same control ends up somewhere else under each. The reading is therefore
 * taken from the words around the figure rather than from the figure, and a
 * request that does not say which one it means grounds neither.
 *
 * A percentage is not a decibel figure however closely a unit follows it, so a
 * token carrying one is skipped rather than read.
 */
export function classifyPromptDecibelFigures(
    maskedScope: string,
    numbers: readonly PromptNumber[]
): PromptDecibelFigure[] {
    const figures: PromptDecibelFigure[] = [];
    for (const number of numbers) {
        const unit = DECIBEL_UNIT_PATTERN.exec(maskedScope.slice(number.end));
        if (!unit || number.raw.endsWith('%')) {
            continue;
        }
        figures.push(classifyFigure(maskedScope, number, number.end + unit[0].length));
    }
    return figures;
}
