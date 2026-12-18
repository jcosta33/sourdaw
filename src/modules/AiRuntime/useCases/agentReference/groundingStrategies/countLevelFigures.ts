import { classifyPromptDecibelFigures } from './classifyPromptDecibelFigures';
import { findPromptNumbers } from './findPromptNumbers';
import { PERCENT_FIGURE } from './latchWithdrawalBeforeUnreadClause';

/** Every percent figure of a text; the shared reading with the global flag, so a match can be counted. */
const EVERY_PERCENT_FIGURE = new RegExp(PERCENT_FIGURE.source, 'giu');

/**
 * How many level figures the masked text states: percent figures in any spelling, plus decibel figures read
 * by the shared decibel classifier. Bar numbers and other bare numbers are no level.
 */
export function countLevelFigures(maskedText: string): number {
    const percents = maskedText.match(EVERY_PERCENT_FIGURE)?.length ?? 0;
    return percents + classifyPromptDecibelFigures(maskedText, findPromptNumbers(maskedText)).length;
}
