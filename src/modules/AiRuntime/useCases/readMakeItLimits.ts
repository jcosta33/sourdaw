import { type PerceptualConstraint } from '../models/PerceptualConstraint';

import { blankRanges } from './agentReference/blankRanges';

const LOUDER_LIMIT = /\b(?:do not|don['’]?t|never)\s+make\s+it[^\S\n]+(?:any[^\S\n]+)?louder\b/giu;
/** All that may follow the limit once protections are blanked: punctuation that closes it and one courtesy. */
const CLOSING = /^[\s,]*(?:(?:please|pls|thanks|thank you)[\s,]*)?(?:[.!]\s*)?$/iu;
/** Courtesy and joining words, which ask for nothing by themselves. */
const FILLER =
    /\b(?:please|pls|thanks|thank you|and|but|or|also|so|then|ok|okay|hey|hi|just|actually|now|no|oh|yes|well)\b/giu;

/**
 * The request with "don't make it louder" blanked, so it is not taken for a withdrawal. The limit is
 * accepted only when the run holds it: a mix loudness bound was recorded, a change is asked before it,
 * and no words follow it that could widen or take it back. Otherwise the request stays as written.
 */
export function blankHeldLimit(
    prompt: string,
    held: {
        constraints: readonly PerceptualConstraint[];
        protectedClauses: Parameters<typeof blankRanges>[1];
    }
): string {
    const bounded = held.constraints.some(
        ({ constraintId, scope }) => constraintId === 'loudness-not-raised-v1' && scope.kind === 'mix'
    );
    const [limit, another] = prompt.matchAll(LOUDER_LIMIT);
    if (!bounded || limit === undefined || another !== undefined) {
        return prompt;
    }
    const end = limit.index + limit[0].length;
    const before = prompt.slice(0, limit.index);
    const asksBefore = /\p{L}/u.test(before.replaceAll(FILLER, ' ')) && !/\bloud(?:er)?\b/iu.test(before);
    const closes = CLOSING.test(blankRanges(prompt, held.protectedClauses, ' ').slice(end));
    if (!asksBefore || !closes) {
        return prompt;
    }
    return blankRanges(prompt, [{ start: limit.index, end }], ' ');
}
