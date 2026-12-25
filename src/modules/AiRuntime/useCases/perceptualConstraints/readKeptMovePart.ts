import {
    AFTER_NON_AND_JOINER,
    ANY,
    DIRECTION_LEAD,
    DIRECTION_LIST,
    FROM,
    JOINED_CLAUSE_END,
    LIST_JOIN,
    MOVE_LEAD_ADVERB,
    MOVE_LEAD_VERB,
    OBJECT_LIST,
    OBJECT_MEMBERS,
    TRAILING_MOVE_TAIL,
} from './constraintClauseWords';
import { DIRECTION, directionConstraintIds, type MeasuredConstraintId, WORD_END } from './constraintDirections';
import { createUnmeasuredMatcher, UNMEASURED_START } from './matchUnmeasuredMembers';
import { CONTINUATION_OBJECT_CHARACTER, PREVENTING_VERB } from './readQualityPattern';
import { describeUnmeasuredTerms, UNMEASURED_OPENING_MOVE } from './readSkippedTerms';
import { readUnmeasuredTerms } from './readUnmeasuredTerms';
import { trimToValidDirectionEnd } from './trimToValidDirectionEnd';

/** A kept move's object, read from the prompt, or the object of the part it continues. */
export type MovePart = {
    start: number;
    object: string | null;
    constraintIds: MeasuredConstraintId[];
    /** An unmeasured opening direction the move started with, or null when it started with a measured direction. */
    unmeasured: string | null;
    /** Why the unmeasured members its direction list ended on hold nothing, or null when it ended on none. */
    skipped: string | null;
};

const JOINED_CLAUSE_END_Y = new RegExp(JOINED_CLAUSE_END, 'dyiu');

function hasJoinedClauseEnd(text: string, index: number): boolean {
    JOINED_CLAUSE_END_Y.lastIndex = index;
    const matched = JOINED_CLAUSE_END_Y.exec(text) !== null;
    JOINED_CLAUSE_END_Y.lastIndex = 0;
    return matched;
}

const KEPT_MOVE_LEAD = String.raw`${MOVE_LEAD_ADVERB}${DIRECTION_LEAD}`;

/** "keep the mix from getting louder": a keep, stop or prevent naming the move it prevents. */
export const KEPT_MOVE = new RegExp(
    String.raw`${PREVENTING_VERB}\s+${OBJECT_LIST}\s+${FROM}\s+${KEPT_MOVE_LEAD}${DIRECTION_LIST}${TRAILING_MOVE_TAIL}(?:(?=${UNMEASURED_START})|${JOINED_CLAUSE_END})`,
    'dgiu'
);
/** What joins a later kept move to the one before it: any list joiner, or a semicolon. */
export const KEEP_MOVE_JOIN = String.raw`(?:${LIST_JOIN}|\s*;\s*)`;
/** A joiner for a later kept move without its own "from": any non-"and" list joiner, or a semicolon. */
export const KEEP_MOVE_NON_AND_JOIN = String.raw`${KEEP_MOVE_JOIN}(?:${AFTER_NON_AND_JOINER}|(?<=;\s*))`;
/** A later move under the same keep, its object its own or the one before: "and the drums from getting louder", ", from getting brighter". */
export const KEPT_MOVE_CONTINUATION = new RegExp(
    String.raw`${KEEP_MOVE_JOIN}(?:${OBJECT_LIST}\s+)?${FROM}\s+${KEPT_MOVE_LEAD}${DIRECTION_LIST}${TRAILING_MOVE_TAIL}(?:(?=${UNMEASURED_START})|${JOINED_CLAUSE_END})`,
    'dyiu'
);
export const KEPT_MOVE_NO_FROM_CONTINUATION = new RegExp(
    String.raw`${KEEP_MOVE_NON_AND_JOIN}${OBJECT_LIST}\s+${KEPT_MOVE_LEAD}${DIRECTION_LIST}${TRAILING_MOVE_TAIL}(?:(?=${UNMEASURED_START})|${JOINED_CLAUSE_END})`,
    'dyiu'
);
export const KEPT_MOVE_UNREADABLE_CONTINUATION = new RegExp(
    String.raw`${KEEP_MOVE_JOIN}(?<object>${CONTINUATION_OBJECT_CHARACTER}+?)\s+${FROM}\s+${KEPT_MOVE_LEAD}${DIRECTION_LIST}${TRAILING_MOVE_TAIL}(?:(?=${UNMEASURED_START})|${JOINED_CLAUSE_END})`,
    'dyiu'
);
/** A kept move opening on an unmeasured direction, so any measured later part or trailing direction is still read. */
export const UNMEASURED_KEPT_MOVE = new RegExp(
    String.raw`${PREVENTING_VERB}\s+${OBJECT_LIST}\s+${FROM}\s+${KEPT_MOVE_LEAD}${UNMEASURED_OPENING_MOVE}${TRAILING_MOVE_TAIL}(?:(?=${UNMEASURED_START})|${JOINED_CLAUSE_END})`,
    'dgiu'
);
/** A kept move opening on an uncatalogued non-comparative quality behind a move verb ("from getting harsh", "from sounding boxy"), skipped if standalone. */
export const UNMEASURED_KEPT_QUALITY_OPENING = new RegExp(
    String.raw`${PREVENTING_VERB}\s+${OBJECT_LIST}\s+${FROM}\s+${MOVE_LEAD_ADVERB}${MOVE_LEAD_VERB}\s+(?:${ANY}\s+)?(?<unmeasured>(?!${DIRECTION})\p{L}+${WORD_END})(?:${LIST_JOIN}(?<trailing>${DIRECTION}(?:${LIST_JOIN}${DIRECTION})*))?${TRAILING_MOVE_TAIL}(?:(?=${UNMEASURED_START})|${JOINED_CLAUSE_END})`,
    'dgiu'
);
/** A later prevented uncatalogued quality behind a move verb ("and the drums from getting harsh"), so the chain records it unsupported and keeps reading. */
export const UNMEASURED_KEPT_QUALITY_CONTINUATION = new RegExp(
    String.raw`${KEEP_MOVE_JOIN}(?:(?<object>${OBJECT_MEMBERS}|${CONTINUATION_OBJECT_CHARACTER}+?)\s+)?${FROM}\s+${MOVE_LEAD_ADVERB}${MOVE_LEAD_VERB}\s+(?:${ANY}\s+)?(?<unmeasured>(?!${DIRECTION})\p{L}+${WORD_END})(?:${LIST_JOIN}(?<trailing>${DIRECTION}(?:${LIST_JOIN}${DIRECTION})*))?${TRAILING_MOVE_TAIL}${JOINED_CLAUSE_END}`,
    'dyiu'
);

/** The move's own object, or, for "…, from getting brighter", the object of the part it continues. */
function moveObjectOf(match: RegExpExecArray, prompt: string, fallbackObject: string | null): string | null {
    const span = match.indices?.groups?.object;
    if (span !== undefined) {
        return prompt.slice(span[0], span[1]);
    }
    return fallbackObject;
}

const MOVE_CONTINUATION_HEAD = new RegExp(
    String.raw`(?:${KEEP_MOVE_JOIN}(?:${OBJECT_LIST}\s+)?${FROM}\s+|${KEEP_MOVE_NON_AND_JOIN}${OBJECT_LIST}\s+)${KEPT_MOVE_LEAD}`,
    'dyiu'
);

function hasNextMoveContinuation(text: string, index: number): boolean {
    MOVE_CONTINUATION_HEAD.lastIndex = index;
    const matched = MOVE_CONTINUATION_HEAD.exec(text) !== null;
    MOVE_CONTINUATION_HEAD.lastIndex = 0;
    return matched;
}

function isValidMoveEnd(text: string, end: number): boolean {
    return (
        createUnmeasuredMatcher(text)(end) !== null ||
        hasJoinedClauseEnd(text, end) ||
        hasNextMoveContinuation(text, end)
    );
}

export function readMovePart(
    match: RegExpExecArray,
    unread: string,
    prompt: string,
    fallbackObject: string | null = null
): { part: { kind: 'move'; part: MovePart }; end: number } | null {
    const valid = trimToValidDirectionEnd(match, unread, isValidMoveEnd);
    if (valid === null) {
        return null;
    }
    const baseEnd = valid.index + valid[0].length;
    const skippedEnd = createUnmeasuredMatcher(unread)(baseEnd);
    const object = moveObjectOf(valid, prompt, fallbackObject);
    const unmeasured = valid.groups?.unmeasured ?? null;
    const direction = unmeasured === null ? valid.groups?.direction : valid.groups?.trailing;
    const constraintIds = direction === undefined ? [] : directionConstraintIds(direction);
    let skipped: string | null = null;
    if (skippedEnd !== null) {
        skipped = describeUnmeasuredTerms(readUnmeasuredTerms(unread.slice(baseEnd, skippedEnd)));
    }
    return {
        part: { kind: 'move', part: { start: valid.index, object, constraintIds, unmeasured, skipped } },
        end: skippedEnd ?? baseEnd,
    };
}
