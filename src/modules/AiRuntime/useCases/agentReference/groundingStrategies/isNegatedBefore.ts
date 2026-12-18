import { isNegatedIntent } from './isNegatedIntent';

/** A word right before a chord request that declines, withholds or replaces it. */
const LOCAL_NEGATION = /\b(?:no|cannot|can['’]t|won['’]t|shouldn['’]t|stop|avoid|without|instead)\b/iu;

/** Whether the words before a chord request negate, decline or withhold it. */
export function isNegatedBefore(prefix: string): boolean {
    return LOCAL_NEGATION.test(prefix) || isNegatedIntent(`${prefix} add chord`, 'add chord');
}
