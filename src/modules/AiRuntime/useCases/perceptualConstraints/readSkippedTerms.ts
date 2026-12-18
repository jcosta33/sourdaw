import {
    ANY,
    CLAUSE_STOP,
    DIRECTION_LEAD,
    LIST_JOIN,
    LISTED_MOVE,
    MOVE_JOIN,
    OBJECT_MEMBERS,
    TO,
} from './constraintClauseWords';
import { DIRECTION, UNMEASURED_COMPARATIVE } from './constraintDirections';

/** A member that names no measured quality, its own object before it or not: "or harsher", "the drums punchier". */
export const UNMEASURED_MEMBER = String.raw`${LIST_JOIN}(?:${OBJECT_MEMBERS}\s+)?`;
/** Moves no measurement reads, each with the join after it, standing before a measured one: "punchier or" in "punchier or louder". */
export const UNMEASURED_RUN = String.raw`(?:${UNMEASURED_COMPARATIVE}${MOVE_JOIN})*`;
/**
 * The moves a clause opens on, bound to one object: a list in any mix of measured and unmeasured moves
 * that ends on a measured one ("don't make the drums punchier, harsher or louder", "don't make it
 * louder, punchier or brighter"), or one unmeasured move alone ("don't make the drums punchier"). An
 * unmeasured member after the last measured one ("louder or harsher") is the tail, read below.
 */
export const OPENING_MOVES = String.raw`(?<moves>(?<direction>(?:${LISTED_MOVE}${MOVE_JOIN})*${DIRECTION}|${UNMEASURED_COMPARATIVE}))`;
/**
 * The moves a later object goes on to name, which hold at least one measured move: "the drums punchier or
 * louder". `moves` marks a move list, the one `direction` whose unmeasured words a part collects; a level
 * verb's `direction` is a verb, never a comparative.
 */
export const CONTINUATION_MOVES = String.raw`(?<moves>(?<direction>${UNMEASURED_RUN}${DIRECTION}(?:${MOVE_JOIN}${LISTED_MOVE})*))`;
/**
 * A later object with a measured move of its own, which a direction clause ends before: "don't make it
 * louder or the vocal quieter", "don't make the vocal louder or the drums punchier or louder".
 */
export const NEXT_DIRECTION_AHEAD = String.raw`(?=${LIST_JOIN}(?!${ANY}\b)${OBJECT_MEMBERS}(?:\s+${TO})?\s+${DIRECTION_LEAD}${UNMEASURED_RUN}${DIRECTION})`;
/**
 * The list members naming no measured quality that end a direction list, after the directions it
 * bounds: the "or harsher" of "without making it louder or harsher", which bounds nothing measured, and
 * the "the drums punchier or the bass boomier" of "don't make the vocal louder, the drums punchier or the
 * bass boomier", whose members each carry an object of their own. They end at a clause end or before a
 * later part naming a measured move ("the drums punchier" in "..., the drums punchier or the bass louder").
 */
export const UNMEASURED_MEMBERS = String.raw`(?:${UNMEASURED_MEMBER}${UNMEASURED_COMPARATIVE})+(?=${CLAUSE_STOP}|${NEXT_DIRECTION_AHEAD})`;
/** The same members, captured as `skipped` where a keep's move list ends on them: "from getting louder or harsher". */
export const UNMEASURED_MEMBER_TAIL = String.raw`(?<skipped>${UNMEASURED_MEMBERS})`;

/*
 * The earlier readings of the same words, kept for the modal and purpose openings ("the vocal mustn't get
 * louder", "so the vocal doesn't get louder"), which read exactly as before #7950 whatever moves follow.
 * The patterns that use the wider reading use the definitions above. Retiring the twins is #8684.
 */

/**
 * `NEXT_DIRECTION_AHEAD` as it read before #7950: a later object whose own move names a measured direction first, so an
 * unmeasured move before it does not end the clause.
 */
export const MAIN_NEXT_DIRECTION_AHEAD = String.raw`(?=${LIST_JOIN}(?!${ANY}\b)${OBJECT_MEMBERS}(?:\s+${TO})?\s+${DIRECTION_LEAD}${DIRECTION})`;
/** `UNMEASURED_MEMBERS` as it read before #7950: members naming no measured quality that end a direction list at a clause end only. */
export const MAIN_UNMEASURED_MEMBERS = String.raw`(?:${UNMEASURED_MEMBER}${UNMEASURED_COMPARATIVE})+(?=${CLAUSE_STOP})`;
/**
 * The opening move as it read before #7950: the move a clause opens on when no measurement reads it, and the measured moves
 * its list goes on to name for the same object ("punchier" and "louder" of "punchier or louder"). Its
 * `unmeasured` and `trailing` groups are read by the part reader.
 */
export const MAIN_UNMEASURED_OPENING_MOVE = String.raw`(?<unmeasured>${UNMEASURED_COMPARATIVE})(?:${LIST_JOIN}(?<trailing>${DIRECTION}(?:${LIST_JOIN}${DIRECTION})*))?`;

/** Why the unmeasured terms hold nothing, whichever members of a list named them: "harsher" is one nothing measures. */
export function describeUnmeasuredTerms(terms: readonly string[]): string {
    return `No measurement the application takes shows that ${terms.map((term) => `“${term}”`).join(' and ')} holds.`;
}
