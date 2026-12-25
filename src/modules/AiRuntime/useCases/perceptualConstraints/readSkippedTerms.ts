import { CLAUSE_STOP, LIST_JOIN, MEMBER_JOIN, OBJECT_MEMBER, OBJECT_MEMBERS } from './constraintClauseWords';
import { DIRECTION, UNMEASURED_COMPARATIVE } from './constraintDirections';

/** A member that names no measured quality, its own object before it or not: "or harsher", "the drums punchier". */
export const UNMEASURED_MEMBER = String.raw`${LIST_JOIN}(?:${OBJECT_MEMBERS}\s+)?`;
const UNMEASURED_OBJ_END = String.raw`${OBJECT_MEMBER}\s+${UNMEASURED_COMPARATIVE}(?=${LIST_JOIN}|${CLAUSE_STOP})`;
const UNMEASURED_BARE_END = String.raw`${UNMEASURED_COMPARATIVE}(?=${LIST_JOIN}|${CLAUSE_STOP})`;
const UNMEASURED_END_UNIT = String.raw`(?:${UNMEASURED_OBJ_END}|${UNMEASURED_BARE_END})`;
const UNMEASURED_CARRIED_OBJECT = String.raw`${OBJECT_MEMBER}${MEMBER_JOIN}(?=${OBJECT_MEMBER})`;
const CARRIED_OBJECT_CHAIN = String.raw`(?:(?!${UNMEASURED_OBJ_END})${UNMEASURED_CARRIED_OBJECT})+`;
const UNMEASURED_LEADING_UNIT = String.raw`(?=(?<unmeasuredUnit>${UNMEASURED_END_UNIT}${LIST_JOIN}|(?=(?<unmeasuredCarry>${CARRIED_OBJECT_CHAIN}))\k<unmeasuredCarry>${UNMEASURED_OBJ_END}${LIST_JOIN}))\k<unmeasuredUnit>`;
/**
 * The list members naming no measured quality that end a direction list, after the directions it
 * bounds: the "or harsher" of "without making it louder or harsher", which bounds nothing measured, and
 * the "the drums punchier or the bass boomier" of "don't make the vocal louder, the drums punchier or the
 * bass boomier", whose members each carry an object of their own.
 */
export const UNMEASURED_MEMBERS = String.raw`${LIST_JOIN}(?:${UNMEASURED_LEADING_UNIT})*(?=(?<unmeasuredLast>${UNMEASURED_END_UNIT}|(?=(?<unmeasuredLastCarry>${CARRIED_OBJECT_CHAIN}))\k<unmeasuredLastCarry>${UNMEASURED_OBJ_END}))\k<unmeasuredLast>(?=${CLAUSE_STOP})`;
/** The same members, captured as `skipped` where a keep's move list ends on them: "from getting louder or harsher". */
export const UNMEASURED_MEMBER_TAIL = String.raw`(?<skipped>${UNMEASURED_MEMBERS})`;
/**
 * The move a clause opens on when no measurement reads it, and the measured moves its list goes on to
 * name for the same object: the "punchier" and "louder" of "don't make the drums punchier or louder".
 */
export const UNMEASURED_OPENING_MOVE = String.raw`(?<unmeasured>${UNMEASURED_COMPARATIVE})(?:${LIST_JOIN}(?<trailing>${DIRECTION}(?:${LIST_JOIN}${DIRECTION})*))?`;

/** Why the unmeasured terms hold nothing, whichever members of a list named them: "harsher" is one nothing measures. */
export function describeUnmeasuredTerms(terms: readonly string[]): string {
    return `No measurement the application takes shows that ${terms.map((term) => `“${term}”`).join(' and ')} holds.`;
}
