import {
    ANY,
    CLAUSE_STOP,
    DETERMINER,
    LIST_JOIN,
    MEMBER_JOIN,
    NON_DET_OBJECT_MEMBER,
    OBJECT_MEMBER,
    OBJECT_WORD,
} from './constraintClauseWords';
import { DIRECTION, UNMEASURED_COMPARATIVE } from './constraintDirections';

/** Cheap non-nested prefix that flags a potential unmeasured list tail before running the iterative matcher. */
export const UNMEASURED_START = String.raw`${LIST_JOIN}(?:${OBJECT_MEMBER}|${UNMEASURED_COMPARATIVE})`;

const LIST_JOIN_Y = new RegExp(LIST_JOIN, 'dyiu');
const MEMBER_JOIN_Y = new RegExp(MEMBER_JOIN, 'dyiu');
const DET_Y = new RegExp(DETERMINER, 'dyiu');
const OBJECT_WORD_Y = new RegExp(OBJECT_WORD, 'dyiu');
const NON_DET_OBJECT_MEMBER_Y = new RegExp(NON_DET_OBJECT_MEMBER, 'dyiu');
const SPACE_Y = /\s+/duy;
const UNMEASURED_CMP_Y = new RegExp(UNMEASURED_COMPARATIVE, 'dyiu');
const CLAUSE_STOP_Y = new RegExp(CLAUSE_STOP, 'dyiu');
const DIRECTION_Y = new RegExp(DIRECTION, 'dyiu');
const DIR_STEP_Y = new RegExp(String.raw`${LIST_JOIN}(?:${ANY}\s+)?${DIRECTION}`, 'dyiu');
const WORD_SPLIT_CHARS = new Set(['&', '—']);

function execAt(pattern: RegExp, text: string, pos: number): number | null {
    pattern.lastIndex = pos;
    const match = pattern.exec(text);
    return match === null ? null : match.index + match[0].length;
}

function collectWordSplitEnds(text: string, start: number, wordEnd: number): number[] {
    const splits: number[] = [];
    for (let index = start + 1; index < wordEnd; index++) {
        if (WORD_SPLIT_CHARS.has(text[index]!)) {
            splits.push(index);
        }
    }
    return splits;
}

function objectMemberEnds(text: string, pos: number): number[] {
    const detEnd = execAt(DET_Y, text, pos);
    if (detEnd !== null) {
        const ends: number[] = [];
        let cursor = detEnd;
        for (let count = 0; count < 3; count++) {
            const spEnd = execAt(SPACE_Y, text, cursor);
            if (spEnd === null) {
                break;
            }
            const wordEnd = execAt(OBJECT_WORD_Y, text, spEnd);
            if (wordEnd === null) {
                break;
            }
            ends.push(wordEnd);
            const splits = collectWordSplitEnds(text, spEnd, wordEnd);
            for (let index = splits.length - 1; index >= 0; index--) {
                ends.push(splits[index]!);
            }
            cursor = wordEnd;
        }
        if (ends.length > 0) {
            return ends;
        }
    }
    const nonDetEnd = execAt(NON_DET_OBJECT_MEMBER_Y, text, pos);
    return nonDetEnd === null ? [] : [nonDetEnd];
}

function resetPatterns(): void {
    LIST_JOIN_Y.lastIndex = 0;
    MEMBER_JOIN_Y.lastIndex = 0;
    DET_Y.lastIndex = 0;
    OBJECT_WORD_Y.lastIndex = 0;
    NON_DET_OBJECT_MEMBER_Y.lastIndex = 0;
    SPACE_Y.lastIndex = 0;
    UNMEASURED_CMP_Y.lastIndex = 0;
    CLAUSE_STOP_Y.lastIndex = 0;
    DIRECTION_Y.lastIndex = 0;
    DIR_STEP_Y.lastIndex = 0;
}

type Mode = 0 | 1 | 2;
type Frame = { pos: number; mode: Mode; expanded: boolean };

/**
 * Matches `(?:LIST_JOIN (?:OBJECT_MEMBERS \s+)? UNMEASURED_COMPARATIVE)+ (?=CLAUSE_STOP)` anchored at
 * `start` in linear time and bounded stack depth, returning the end offset or `null`.
 */
export function matchUnmeasuredMembers(text: string, start: number): number | null {
    try {
        const firstJoinEnd = execAt(LIST_JOIN_Y, text, start);
        if (firstJoinEnd === null) {
            return null;
        }
        const failed = new Uint8Array(text.length + 1);
        const stack: Frame[] = [{ pos: firstJoinEnd, mode: 1, expanded: false }];

        while (stack.length > 0) {
            const frame = stack.pop()!;
            const { pos, mode, expanded } = frame;
            const bit = 1 << mode;

            if (expanded) {
                if (mode === 0 && execAt(CLAUSE_STOP_Y, text, pos) !== null) {
                    return pos;
                }
                failed[pos] |= bit;
                continue;
            }

            if ((failed[pos]! & bit) !== 0) {
                continue;
            }

            stack.push({ pos, mode, expanded: true });

            if (mode === 0) {
                const joinEnd = execAt(LIST_JOIN_Y, text, pos);
                if (joinEnd !== null && (failed[joinEnd]! & (1 << 1)) === 0) {
                    stack.push({ pos: joinEnd, mode: 1, expanded: false });
                }
            } else if (mode === 1) {
                const cmpEnd = execAt(UNMEASURED_CMP_Y, text, pos);
                if (cmpEnd !== null && (failed[cmpEnd]! & 1) === 0) {
                    stack.push({ pos: cmpEnd, mode: 0, expanded: false });
                }
                const objEnds = objectMemberEnds(text, pos);
                for (let index = objEnds.length - 1; index >= 0; index--) {
                    const objEnd = objEnds[index]!;
                    if ((failed[objEnd]! & (1 << 2)) === 0) {
                        stack.push({ pos: objEnd, mode: 2, expanded: false });
                    }
                }
            } else {
                const spEnd = execAt(SPACE_Y, text, pos);
                if (spEnd !== null) {
                    const cmpEnd = execAt(UNMEASURED_CMP_Y, text, spEnd);
                    if (cmpEnd !== null && (failed[cmpEnd]! & 1) === 0) {
                        stack.push({ pos: cmpEnd, mode: 0, expanded: false });
                    }
                }
                const joinEnd = execAt(MEMBER_JOIN_Y, text, pos);
                if (joinEnd !== null) {
                    const objEnds = objectMemberEnds(text, joinEnd);
                    for (let index = objEnds.length - 1; index >= 0; index--) {
                        const objEnd = objEnds[index]!;
                        if ((failed[objEnd]! & (1 << 2)) === 0) {
                            stack.push({ pos: objEnd, mode: 2, expanded: false });
                        }
                    }
                }
            }
        }

        return null;
    } finally {
        resetPatterns();
    }
}

/** Checks whether a direction clause ending at `end` stops at a valid boundary or an unmeasured list tail. */
export function createDirectionEndChecker(
    directionClauseStop: string,
    nextDirectionAhead: string
): (masked: string, end: number) => boolean {
    const stopY = new RegExp(directionClauseStop, 'dyiu');
    const nextY = new RegExp(nextDirectionAhead, 'dyiu');
    return (masked: string, end: number): boolean => {
        try {
            stopY.lastIndex = end;
            nextY.lastIndex = end;
            return (
                stopY.exec(masked) !== null ||
                nextY.exec(masked) !== null ||
                matchUnmeasuredMembers(masked, end) !== null
            );
        } finally {
            stopY.lastIndex = 0;
            nextY.lastIndex = 0;
        }
    };
}

function directionPrefixEnds(text: string, groupStart: number, groupEnd: number): number[] {
    const ends: number[] = [];
    try {
        let cursor = execAt(DIRECTION_Y, text, groupStart);
        while (cursor !== null && cursor <= groupEnd) {
            ends.push(cursor);
            cursor = execAt(DIR_STEP_Y, text, cursor);
        }
    } finally {
        DIRECTION_Y.lastIndex = 0;
        DIR_STEP_Y.lastIndex = 0;
    }
    return ends;
}

/**
 * Accepts `match` if its end satisfies `isValidEnd`, or backtracks trailing items from its `direction`
 * or `trailing` list until a prefix satisfies `isValidEnd`. Returns `null` when no prefix does.
 */
export function trimToValidDirectionEnd(
    match: RegExpExecArray,
    text: string,
    isValidEnd: (text: string, end: number) => boolean
): RegExpExecArray | null {
    const fullEnd = match.index + match[0].length;
    if (isValidEnd(text, fullEnd)) {
        return match;
    }
    const groupName =
        match.groups?.direction !== undefined ? 'direction' : match.groups?.trailing !== undefined ? 'trailing' : null;
    const groupSpan = groupName === null ? undefined : match.indices?.groups?.[groupName];
    if (groupName !== null && groupSpan !== undefined && groupSpan[1] === fullEnd) {
        const ends = directionPrefixEnds(text, groupSpan[0], groupSpan[1]);
        for (let index = ends.length - 2; index >= 0; index--) {
            const newEnd = ends[index]!;
            if (isValidEnd(text, newEnd)) {
                match[0] = text.slice(match.index, newEnd);
                if (match.indices !== undefined) {
                    match.indices[0] = [match.index, newEnd];
                    if (match.indices.groups !== undefined) {
                        match.indices.groups[groupName] = [groupSpan[0], newEnd];
                    }
                }
                if (match.groups !== undefined) {
                    match.groups[groupName] = text.slice(groupSpan[0], newEnd);
                }
                return match;
            }
        }
    }
    const unmeasuredSpan = match.indices?.groups?.unmeasured;
    if (groupName === 'trailing' && unmeasuredSpan !== undefined && isValidEnd(text, unmeasuredSpan[1])) {
        const newEnd = unmeasuredSpan[1];
        match[0] = text.slice(match.index, newEnd);
        if (match.indices !== undefined) {
            match.indices[0] = [match.index, newEnd];
            if (match.indices.groups !== undefined) {
                delete match.indices.groups.trailing;
            }
        }
        if (match.groups !== undefined) {
            delete match.groups.trailing;
        }
        return match;
    }
    return null;
}

/** Filters and trims `matches` to those ending at a valid direction boundary (never flattening `RegExpExecArray`). */
export function trimDirectionMatches(
    matches: readonly RegExpExecArray[],
    text: string,
    isValidEnd: (text: string, end: number) => boolean
): RegExpExecArray[] {
    const valid: RegExpExecArray[] = [];
    for (const match of matches) {
        const trimmed = trimToValidDirectionEnd(match, text, isValidEnd);
        if (trimmed !== null) {
            valid.push(trimmed);
        }
    }
    return valid;
}

/** Groups direction-clause end validation and backtracking over the caller's stop and next-direction patterns. */
export function createDirectionBoundary(directionClauseStop: string, nextDirectionAhead: string) {
    const isEnd = createDirectionEndChecker(directionClauseStop, nextDirectionAhead);
    return {
        trim: (match: RegExpExecArray, text: string) => trimToValidDirectionEnd(match, text, isEnd),
        trimAll: (matches: readonly RegExpExecArray[], text: string) => trimDirectionMatches(matches, text, isEnd),
    };
}
