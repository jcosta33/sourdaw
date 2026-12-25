import {
    ANY,
    CLAUSE_STOP,
    DETERMINER,
    DIRECTION_LEAD,
    LIST_JOIN,
    MEMBER_JOIN,
    NON_DET_OBJECT_MEMBER,
    OBJECT_MEMBER,
    OBJECT_WORD,
    OR_WORD,
    PREDICATE_WORD,
    TO,
} from './constraintClauseWords';
import { DIRECTION, UNMEASURED_COMPARATIVE, WORD_END } from './constraintDirections';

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
const ANY_WORD_Y = new RegExp(String.raw`${ANY}\b`, 'dyiu');
const NEXT_DIR_TAIL_Y = new RegExp(String.raw`(?:\s+${TO})?\s+${DIRECTION_LEAD}${DIRECTION}`, 'dyiu');
const OR_JOIN_Y = new RegExp(String.raw`\s+${OR_WORD}\s+`, 'dyiu');
const CONSEQUENCE_TAIL_Y = new RegExp(String.raw`\s+${PREDICATE_WORD}${WORD_END}`, 'dyiu');
const WORD_SPLIT_CHARS = new Set(['&', '—']);

function execAt(pattern: RegExp, text: string, pos: number): number | null {
    pattern.lastIndex = pos;
    const match = pattern.exec(text);
    return match === null ? null : match.index + match[0].length;
}

function collectWordSplitEnds(text: string, start: number, wordEnd: number): number[] {
    const splits: number[] = [];
    for (let index = wordEnd - 1; index > start; index--) {
        if (WORD_SPLIT_CHARS.has(text[index]!)) {
            splits.push(index);
        }
    }
    return splits;
}

/**
 * Valid end offsets of an `OBJECT_MEMBER` at `pos` in exact ECMAScript backtracking order:
 * lazy word counts `k=1, k=2, k=3` first, then word-internal `&`/`—` splits unwinding from `k=3` down to `k=1`.
 */
export function objectMemberEnds(text: string, pos: number): number[] {
    const detEnd = execAt(DET_Y, text, pos);
    if (detEnd !== null) {
        const wordEnds: number[] = [];
        const splitGroups: number[][] = [];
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
            wordEnds.push(wordEnd);
            const splits = collectWordSplitEnds(text, spEnd, wordEnd);
            if (splits.length > 0) {
                splitGroups.push(splits);
            }
            cursor = wordEnd;
        }
        if (wordEnds.length > 0) {
            for (let index = splitGroups.length - 1; index >= 0; index--) {
                wordEnds.push(...splitGroups[index]!);
            }
            return wordEnds;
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
    ANY_WORD_Y.lastIndex = 0;
    NEXT_DIR_TAIL_Y.lastIndex = 0;
    OR_JOIN_Y.lastIndex = 0;
    CONSEQUENCE_TAIL_Y.lastIndex = 0;
}

type Mode = 0 | 1 | 2;
type Frame = { pos: number; mode: Mode; expanded: boolean };

/**
 * Creates a memoized iterative matcher for `(?:LIST_JOIN (?:OBJECT_MEMBERS \s+)? UNMEASURED_COMPARATIVE)+ (?=CLAUSE_STOP)`
 * over one immutable `text`, sharing its 3-state failure bitset across every call on that `text`.
 */
export function createUnmeasuredMatcher(text: string): (start: number) => number | null {
    const failed = new Uint8Array(text.length + 1);

    return (start: number): number | null => {
        try {
            const firstJoinEnd = execAt(LIST_JOIN_Y, text, start);
            if (firstJoinEnd === null || (failed[firstJoinEnd]! & (1 << 1)) !== 0) {
                return null;
            }
            const stack: Frame[] = [{ pos: firstJoinEnd, mode: 1, expanded: false }];

            while (stack.length > 0) {
                const { pos, mode, expanded } = stack.pop()!;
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
    };
}

/** Matches an unmeasured list tail anchored at `start`, returning the end offset or `null`. */
export function matchUnmeasuredMembers(text: string, start: number): number | null {
    return createUnmeasuredMatcher(text)(start);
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
    let groupName: 'direction' | 'trailing' | null = null;
    if (match.groups?.direction !== undefined) {
        groupName = 'direction';
    } else if (match.groups?.trailing !== undefined) {
        groupName = 'trailing';
    }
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

function applyExtendedDirection(
    match: RegExpExecArray,
    dirMatch: RegExpExecArray,
    text: string,
    objectStart: number,
    objectEnd: number
): RegExpExecArray {
    const newEnd = dirMatch.index + dirMatch[0].length;
    const extendedObject = text.slice(objectStart, objectEnd);
    match[0] = text.slice(match.index, newEnd);
    match.groups = { ...match.groups, ...dirMatch.groups, object: extendedObject };
    if (match.indices !== undefined) {
        match.indices[0] = [match.index, newEnd];
        match.indices.groups = {
            ...match.indices.groups,
            ...dirMatch.indices?.groups,
            object: [objectStart, objectEnd],
        };
    }
    return match;
}

function tryOptionalObject(
    match: RegExpExecArray,
    text: string,
    objectStart: number,
    directionCoreY: RegExp,
    isValidEnd: (text: string, end: number) => boolean
): RegExpExecArray | null {
    let wsStart = objectStart;
    while (wsStart > match.index && /\s/u.test(text[wsStart - 1]!)) {
        wsStart--;
    }
    if (wsStart >= objectStart) {
        return null;
    }
    directionCoreY.lastIndex = wsStart;
    const dirMatch = directionCoreY.exec(text);
    if (dirMatch === null) {
        return null;
    }
    const trimmed = trimToValidDirectionEnd(dirMatch, text, isValidEnd);
    if (trimmed === null) {
        return null;
    }
    const newEnd = trimmed.index + trimmed[0].length;
    match[0] = text.slice(match.index, newEnd);
    const nextGroups = { ...match.groups, ...trimmed.groups };
    delete nextGroups.object;
    match.groups = nextGroups;
    if (match.indices !== undefined) {
        match.indices[0] = [match.index, newEnd];
        const nextIndices = { ...match.indices.groups, ...trimmed.indices?.groups };
        delete nextIndices.object;
        match.indices.groups = nextIndices;
    }
    return match;
}

/**
 * When an `UNMEASURED_OPENING_MOVE` right after `object` fails boundary trimming because `UNMEASURED_START`
 * stopped `OBJECT_LIST` early (e.g. `"the drums warmer or the bass punchier or louder"`), extends
 * `OBJECT_LIST` lazily across `OBJECT_MEMBER` / `MEMBER_JOIN` steps using a shared failure cache.
 */
function extendObjectForOpeningMove(
    match: RegExpExecArray,
    text: string,
    directionCoreY: RegExp,
    isValidEnd: (text: string, end: number) => boolean,
    optionalObject: boolean
): RegExpExecArray | null {
    const objSpan = match.indices?.groups?.object;
    if (objSpan === undefined) {
        return null;
    }
    const objectStart = objSpan[0];
    const visited = new Uint8Array(text.length + 1);
    const stack: number[] = [];

    try {
        if (
            match.groups?.unmeasured !== undefined &&
            match.groups.direction === undefined &&
            match.indices?.groups?.unmeasured !== undefined
        ) {
            const initialEnds = objectMemberEnds(text, objectStart);
            for (let index = initialEnds.length - 1; index >= 0; index--) {
                stack.push(initialEnds[index]!);
            }
            while (stack.length > 0) {
                const objEnd = stack.pop()!;
                if (visited[objEnd] !== 0) {
                    continue;
                }
                visited[objEnd] = 1;

                if (objEnd > objSpan[1]) {
                    directionCoreY.lastIndex = objEnd;
                    const dirMatch = directionCoreY.exec(text);
                    if (dirMatch !== null) {
                        const trimmed = trimToValidDirectionEnd(dirMatch, text, isValidEnd);
                        if (trimmed !== null) {
                            return applyExtendedDirection(match, trimmed, text, objectStart, objEnd);
                        }
                    }
                }

                const joinEnd = execAt(MEMBER_JOIN_Y, text, objEnd);
                if (joinEnd !== null) {
                    const nextEnds = objectMemberEnds(text, joinEnd);
                    for (let index = nextEnds.length - 1; index >= 0; index--) {
                        const nextEnd = nextEnds[index]!;
                        if (visited[nextEnd] === 0) {
                            stack.push(nextEnd);
                        }
                    }
                }
            }
        }

        // On patterns with an optional object (e.g. `don't make master\r\nharsher`, `I don't want master\r\ndarker`), retry omitting `object`.
        if (optionalObject) {
            return tryOptionalObject(match, text, objectStart, directionCoreY, isValidEnd);
        }
    } finally {
        resetPatterns();
        directionCoreY.lastIndex = 0;
    }

    return null;
}

/**
 * Creates a memoized iterative checker for `CONSEQUENCE_AHEAD`
 * (`\s+ OR_WORD \s+ OBJECT_MEMBERS \s+ PREDICATE_WORD WORD_END`) over one immutable `text`.
 */
function createConsequenceChecker(text: string): (end: number) => boolean {
    const failedMember = new Uint8Array(text.length + 1);

    return (start: number): boolean => {
        try {
            const firstJoinEnd = execAt(OR_JOIN_Y, text, start);
            if (firstJoinEnd === null) {
                return false;
            }
            const stack: number[] = [];
            const initialEnds = objectMemberEnds(text, firstJoinEnd);
            for (let index = initialEnds.length - 1; index >= 0; index--) {
                const objEnd = initialEnds[index]!;
                if (failedMember[objEnd] === 0) {
                    stack.push(objEnd);
                }
            }
            while (stack.length > 0) {
                const objEnd = stack.pop()!;
                if (failedMember[objEnd] !== 0) {
                    continue;
                }
                if (execAt(CONSEQUENCE_TAIL_Y, text, objEnd) !== null) {
                    return true;
                }
                failedMember[objEnd] = 1;
                const joinEnd = execAt(MEMBER_JOIN_Y, text, objEnd);
                if (joinEnd !== null) {
                    const nextEnds = objectMemberEnds(text, joinEnd);
                    for (let index = nextEnds.length - 1; index >= 0; index--) {
                        const nextEnd = nextEnds[index]!;
                        if (failedMember[nextEnd] === 0) {
                            stack.push(nextEnd);
                        }
                    }
                }
            }
            return false;
        } finally {
            resetPatterns();
        }
    };
}

/**
 * Creates a memoized iterative checker for `NEXT_DIRECTION_AHEAD`
 * (`LIST_JOIN (?!ANY\b) OBJECT_MEMBERS (?:\s+TO)? \s+ DIRECTION_LEAD DIRECTION`) over one immutable `text`.
 */
function createNextDirectionChecker(text: string): (end: number) => boolean {
    const failedMember = new Uint8Array(text.length + 1);

    return (start: number): boolean => {
        try {
            const firstJoinEnd = execAt(LIST_JOIN_Y, text, start);
            if (firstJoinEnd === null || execAt(ANY_WORD_Y, text, firstJoinEnd) !== null) {
                return false;
            }
            const stack: number[] = [];
            const initialEnds = objectMemberEnds(text, firstJoinEnd);
            for (let index = initialEnds.length - 1; index >= 0; index--) {
                const objEnd = initialEnds[index]!;
                if (failedMember[objEnd] === 0) {
                    stack.push(objEnd);
                }
            }
            while (stack.length > 0) {
                const objEnd = stack.pop()!;
                if (failedMember[objEnd] !== 0) {
                    continue;
                }
                if (execAt(NEXT_DIR_TAIL_Y, text, objEnd) !== null) {
                    return true;
                }
                failedMember[objEnd] = 1;
                const joinEnd = execAt(MEMBER_JOIN_Y, text, objEnd);
                if (joinEnd !== null) {
                    const nextEnds = objectMemberEnds(text, joinEnd);
                    for (let index = nextEnds.length - 1; index >= 0; index--) {
                        const nextEnd = nextEnds[index]!;
                        if (failedMember[nextEnd] === 0) {
                            stack.push(nextEnd);
                        }
                    }
                }
            }
            return false;
        } finally {
            resetPatterns();
        }
    };
}

function createEndCheck(
    hasConsequence: (end: number) => boolean,
    hasNextDirection: (end: number) => boolean,
    unmeasured: (start: number) => number | null
): (masked: string, end: number) => boolean {
    return (masked: string, end: number): boolean => {
        try {
            return (
                execAt(CLAUSE_STOP_Y, masked, end) !== null ||
                hasConsequence(end) ||
                hasNextDirection(end) ||
                unmeasured(end) !== null
            );
        } finally {
            CLAUSE_STOP_Y.lastIndex = 0;
        }
    };
}

type DirectionBoundaryMode = 'req' | 'opt' | 'want' | 'without';

/**
 * Groups direction-clause end validation, trailing-list backtracking, and `OBJECT_LIST` extension
 * over the caller's direction-core pattern (and optional `want`/`without` core tails) using memoized linear checks.
 */
export function createDirectionBoundary(directionCore?: string, tails: { want?: string; without?: string } = {}) {
    const extDirY = directionCore === undefined ? null : new RegExp(String.raw`\s+${directionCore}`, 'dyiu');
    const extWantY = tails.want === undefined ? null : new RegExp(tails.want, 'dyiu');
    const extWithoutY = tails.without === undefined ? null : new RegExp(tails.without, 'dyiu');

    function makeEndCheck(text: string) {
        return createEndCheck(
            createConsequenceChecker(text),
            createNextDirectionChecker(text),
            createUnmeasuredMatcher(text)
        );
    }

    function trimWith(
        match: RegExpExecArray,
        text: string,
        isEnd: (masked: string, end: number) => boolean,
        mode: DirectionBoundaryMode
    ): RegExpExecArray | null {
        const direct = trimToValidDirectionEnd(match, text, isEnd);
        let coreY = extDirY;
        if (mode === 'without') {
            coreY = extWithoutY;
        } else if (mode === 'want') {
            coreY = extWantY;
        }
        if (direct !== null || coreY === null) {
            return direct;
        }
        return extendObjectForOpeningMove(match, text, coreY, isEnd, mode === 'opt' || mode === 'want');
    }

    function forText(text: string) {
        const isEnd = makeEndCheck(text);
        return (match: RegExpExecArray, mode: DirectionBoundaryMode = 'req'): RegExpExecArray | null =>
            trimWith(match, text, isEnd, mode);
    }

    return {
        forText,
        trim: (match: RegExpExecArray, text: string, mode: DirectionBoundaryMode = 'req') => forText(text)(match, mode),
        trimAll: (
            matches: readonly RegExpExecArray[],
            text: string,
            mode: DirectionBoundaryMode = 'req'
        ): RegExpExecArray[] => {
            const trimOne = forText(text);
            const valid: RegExpExecArray[] = [];
            for (const match of matches) {
                const trimmed = trimOne(match, mode);
                if (trimmed !== null) {
                    valid.push(trimmed);
                }
            }
            return valid;
        },
    };
}
