import {
    ANY,
    CLAUSE_STOP,
    DIRECTION_LEAD,
    LIST_JOIN,
    MEMBER_JOIN,
    OR_WORD,
    PREDICATE_WORD,
    TO,
} from './constraintClauseWords';
import { DIRECTION, WORD_END } from './constraintDirections';
import { createUnmeasuredMatcher } from './matchUnmeasuredMembers';
import { objectMemberEnds } from './objectMemberEnds';
import { trimToValidDirectionEnd } from './trimToValidDirectionEnd';

const LIST_JOIN_Y = new RegExp(LIST_JOIN, 'dyiu');
const MEMBER_JOIN_Y = new RegExp(MEMBER_JOIN, 'dyiu');
const CLAUSE_STOP_Y = new RegExp(CLAUSE_STOP, 'dyiu');
const ANY_WORD_Y = new RegExp(String.raw`${ANY}\b`, 'dyiu');
const NEXT_DIR_TAIL_Y = new RegExp(String.raw`(?:\s+${TO})?\s+${DIRECTION_LEAD}${DIRECTION}`, 'dyiu');
const OR_JOIN_Y = new RegExp(String.raw`\s+${OR_WORD}\s+`, 'dyiu');
const CONSEQUENCE_TAIL_Y = new RegExp(String.raw`\s+${PREDICATE_WORD}${WORD_END}`, 'dyiu');

type EndPredicate = (masked: string, end: number) => boolean;
type DirectionBoundaryMode = 'req' | 'opt' | 'want' | 'without';
type ExtensionContext = { match: RegExpExecArray; text: string; directionCoreY: RegExp; isValidEnd: EndPredicate };

function execAt(pattern: RegExp, text: string, pos: number): number | null {
    pattern.lastIndex = pos;
    const match = pattern.exec(text);
    return match === null ? null : match.index + match[0].length;
}

function resetPatterns(): void {
    LIST_JOIN_Y.lastIndex = 0;
    MEMBER_JOIN_Y.lastIndex = 0;
    CLAUSE_STOP_Y.lastIndex = 0;
    ANY_WORD_Y.lastIndex = 0;
    NEXT_DIR_TAIL_Y.lastIndex = 0;
    OR_JOIN_Y.lastIndex = 0;
    CONSEQUENCE_TAIL_Y.lastIndex = 0;
}

function pushUnseen(stack: number[], ends: readonly number[], seen: Uint8Array): void {
    for (let index = ends.length - 1; index >= 0; index--) {
        const end = ends[index];
        if (end !== undefined && seen[end] === 0) {
            stack.push(end);
        }
    }
}

function applyExtendedDirection(
    context: ExtensionContext,
    dirMatch: RegExpExecArray,
    span: { start: number; end: number }
): RegExpExecArray {
    const { match, text } = context;
    const newEnd = dirMatch.index + dirMatch[0].length;
    match[0] = text.slice(match.index, newEnd);
    match.groups = { ...match.groups, ...dirMatch.groups, object: text.slice(span.start, span.end) };
    if (match.indices !== undefined) {
        match.indices[0] = [match.index, newEnd];
        match.indices.groups = {
            ...match.indices.groups,
            ...dirMatch.indices?.groups,
            object: [span.start, span.end],
        };
    }
    return match;
}

function tryOptionalObject(context: ExtensionContext, objectStart: number): RegExpExecArray | null {
    const { match, text, directionCoreY, isValidEnd } = context;
    let wsStart = objectStart;
    while (wsStart > match.index && /\s/u.test(text[wsStart - 1] ?? '')) {
        wsStart--;
    }
    if (wsStart >= objectStart) {
        return null;
    }
    directionCoreY.lastIndex = wsStart;
    const dirMatch = directionCoreY.exec(text);
    const trimmed = dirMatch === null ? null : trimToValidDirectionEnd(dirMatch, text, isValidEnd);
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

function canExtendOpeningMove(match: RegExpExecArray): boolean {
    return (
        match.groups?.unmeasured !== undefined &&
        match.groups.direction === undefined &&
        match.indices?.groups?.unmeasured !== undefined
    );
}

function tryExtendObjectSpan(context: ExtensionContext, objSpan: readonly [number, number]): RegExpExecArray | null {
    const { text, directionCoreY, isValidEnd } = context;
    const visited = new Uint8Array(text.length + 1);
    const stack: number[] = [];
    pushUnseen(stack, objectMemberEnds(text, objSpan[0]), visited);

    while (stack.length > 0) {
        const objEnd = stack.pop();
        if (objEnd === undefined) {
            break;
        }
        if (visited[objEnd] !== 0) {
            continue;
        }
        visited[objEnd] = 1;
        if (objEnd > objSpan[1]) {
            directionCoreY.lastIndex = objEnd;
            const dirMatch = directionCoreY.exec(text);
            const trimmed = dirMatch === null ? null : trimToValidDirectionEnd(dirMatch, text, isValidEnd);
            if (trimmed !== null) {
                return applyExtendedDirection(context, trimmed, { start: objSpan[0], end: objEnd });
            }
        }
        const joinEnd = execAt(MEMBER_JOIN_Y, text, objEnd);
        if (joinEnd !== null) {
            pushUnseen(stack, objectMemberEnds(text, joinEnd), visited);
        }
    }
    return null;
}

/**
 * When an `UNMEASURED_OPENING_MOVE` right after `object` fails boundary trimming because `UNMEASURED_START`
 * stopped `OBJECT_LIST` early (e.g. `"the drums warmer or the bass punchier or louder"`), extends
 * `OBJECT_LIST` lazily across `OBJECT_MEMBER` / `MEMBER_JOIN` steps using a shared failure cache.
 */
function extendObjectForOpeningMove(context: ExtensionContext, optionalObject: boolean): RegExpExecArray | null {
    const objSpan = context.match.indices?.groups?.object;
    if (objSpan === undefined) {
        return null;
    }
    try {
        if (canExtendOpeningMove(context.match)) {
            const extended = tryExtendObjectSpan(context, objSpan);
            if (extended !== null) {
                return extended;
            }
        }
        // On patterns with an optional object (e.g. `don't make master\r\nharsher`, `I don't want master\r\ndarker`), retry omitting `object`.
        return optionalObject ? tryOptionalObject(context, objSpan[0]) : null;
    } finally {
        resetPatterns();
        context.directionCoreY.lastIndex = 0;
    }
}

function createMemberListChecker(
    text: string,
    open: (start: number) => number | null,
    matchesTail: (objEnd: number) => boolean
): (end: number) => boolean {
    const failedMember = new Uint8Array(text.length + 1);

    return (start: number): boolean => {
        try {
            const firstJoinEnd = open(start);
            if (firstJoinEnd === null) {
                return false;
            }
            const stack: number[] = [];
            pushUnseen(stack, objectMemberEnds(text, firstJoinEnd), failedMember);
            while (stack.length > 0) {
                const objEnd = stack.pop();
                if (objEnd === undefined) {
                    break;
                }
                if (failedMember[objEnd] !== 0) {
                    continue;
                }
                if (matchesTail(objEnd)) {
                    return true;
                }
                failedMember[objEnd] = 1;
                const joinEnd = execAt(MEMBER_JOIN_Y, text, objEnd);
                if (joinEnd !== null) {
                    pushUnseen(stack, objectMemberEnds(text, joinEnd), failedMember);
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
): EndPredicate {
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

/**
 * Groups direction-clause end validation, trailing-list backtracking, and `OBJECT_LIST` extension
 * over the caller's direction-core pattern (and optional `want`/`without` core tails) using memoized linear checks.
 */
export function createDirectionBoundary(directionCore?: string, tails: { want?: string; without?: string } = {}) {
    const extDirY = directionCore === undefined ? null : new RegExp(String.raw`\s+${directionCore}`, 'dyiu');
    const extWantY = tails.want === undefined ? null : new RegExp(tails.want, 'dyiu');
    const extWithoutY = tails.without === undefined ? null : new RegExp(tails.without, 'dyiu');

    function makeEndCheck(text: string): EndPredicate {
        const hasConsequence = createMemberListChecker(
            text,
            (start) => execAt(OR_JOIN_Y, text, start),
            (objEnd) => execAt(CONSEQUENCE_TAIL_Y, text, objEnd) !== null
        );
        const hasNextDirection = createMemberListChecker(
            text,
            (start) => {
                const joinEnd = execAt(LIST_JOIN_Y, text, start);
                return joinEnd === null || execAt(ANY_WORD_Y, text, joinEnd) !== null ? null : joinEnd;
            },
            (objEnd) => execAt(NEXT_DIR_TAIL_Y, text, objEnd) !== null
        );
        return createEndCheck(hasConsequence, hasNextDirection, createUnmeasuredMatcher(text));
    }

    function trimWith(
        match: RegExpExecArray,
        text: string,
        isEnd: EndPredicate,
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
        return extendObjectForOpeningMove(
            { match, text, directionCoreY: coreY, isValidEnd: isEnd },
            mode === 'opt' || mode === 'want'
        );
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
