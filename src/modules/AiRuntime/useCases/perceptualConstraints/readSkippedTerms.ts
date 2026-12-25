import { LIST_JOIN, OBJECT_MEMBERS } from './constraintClauseWords';
import { DIRECTION, UNMEASURED_COMPARATIVE } from './constraintDirections';

/** A member that names no measured quality, its own object before it or not: "or harsher", "the drums punchier". */
export const UNMEASURED_MEMBER = String.raw`${LIST_JOIN}(?:${OBJECT_MEMBERS}\s+)?`;
/**
 * The move a clause opens on when no measurement reads it, and the measured moves its list goes on to
 * name for the same object: the "punchier" and "louder" of "don't make the drums punchier or louder".
 */
export const UNMEASURED_OPENING_MOVE = String.raw`(?<unmeasured>${UNMEASURED_COMPARATIVE})(?:${LIST_JOIN}(?<trailing>${DIRECTION}(?:${LIST_JOIN}${DIRECTION})*))?`;

/** Why the unmeasured terms hold nothing, whichever members of a list named them: "harsher" is one nothing measures. */
export function describeUnmeasuredTerms(terms: readonly string[]): string {
    return `No measurement the application takes shows that ${terms.map((term) => `“${term}”`).join(' and ')} holds.`;
}
