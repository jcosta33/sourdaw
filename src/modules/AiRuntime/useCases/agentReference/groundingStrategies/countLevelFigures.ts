import { classifyPromptDecibelFigures } from './classifyPromptDecibelFigures';
import { findPromptNumbers } from './findPromptNumbers';
import { PERCENT_FIGURE } from './latchWithdrawalBeforeUnreadClause';

/** Every percent figure of a text; the shared reading with the global flag, so a match can be counted. */
const EVERY_PERCENT_FIGURE = new RegExp(PERCENT_FIGURE.source, 'giu');

/**
 * A figure that "from" introduces as the level a change starts at ("from 80%", "from -6 dB"): the source
 * of the change, never a level the request asks for, so it is no figure of the count.
 */
const SOURCE_FIGURE = /\bfrom\s+[-+−–]?\p{N}[\p{N}.,]*\s*(?:[%％٪]|per[\s-]?cent|pct|pc|dB|decibels?)?/giu;

/**
 * How many level figures the masked text states: percent figures in any spelling, plus decibel figures read
 * by the shared decibel classifier, leaving out the figure a "from" names as a change's source. Bar numbers
 * and other bare numbers are no level.
 */
export function countLevelFigures(maskedText: string): number {
    const requested = maskedText.replaceAll(SOURCE_FIGURE, ' ');
    const percents = requested.match(EVERY_PERCENT_FIGURE)?.length ?? 0;
    return percents + classifyPromptDecibelFigures(requested, findPromptNumbers(requested)).length;
}
