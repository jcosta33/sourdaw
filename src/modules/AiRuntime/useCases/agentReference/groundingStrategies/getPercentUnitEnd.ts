import { type PromptNumber } from './levelFigureWords';

/** `%` (or the full-width form) after optional whitespace, then the words that name a percent. */
const PERCENT_SIGN_PATTERN = /^\s*[%％]/u;

const PERCENT_WORD_PATTERN = /^\s*(?:percentage\s+points?|per[\s-]?cent|pct)\b/iu;

/** Where the figure's percent unit ends, or `null` when it states no percent. */
export function getPercentUnitEnd(maskedScope: string, number: PromptNumber): number | null {
    if (number.raw.endsWith('%')) {
        return number.end;
    }
    const rest = maskedScope.slice(number.end);
    const unit = PERCENT_SIGN_PATTERN.exec(rest) ?? PERCENT_WORD_PATTERN.exec(rest);
    return unit ? number.end + unit[0].length : null;
}
