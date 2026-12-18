import { findPromptNumbers } from './findPromptNumbers';
import { type PromptNumber } from './levelFigureWords';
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

/**
 * The first percent figure the scope states as a change ("by 5%", "down 5%", "5% quieter"),
 * or `null` when it states none. A pan figure sharing the scope is not a level and never
 * counts.
 */
export function findRelativePercentFigure(maskedScope: string): PromptNumber | null {
    for (const number of findPromptNumbers(maskedScope)) {
        const unitEnd = getPercentUnitEnd(maskedScope, number);
        if (
            unitEnd !== null &&
            !isPanFigure(maskedScope, number, unitEnd) &&
            readFigureChange(maskedScope, number, unitEnd).reading === 'change'
        ) {
            return number;
        }
    }
    return null;
}
