import {
    CLAUSE_HEAD,
    CLAUSE_SEPARATOR,
    LIST_OPENING,
    MEMBER_JOIN,
    MODAL_NEGATION,
    OBJECT_MEMBER,
} from './constraintClauseWords';
import { objectMemberEnds } from './objectMemberEnds';

const FULL_OBJECT_MEMBER = String.raw`${OBJECT_MEMBER}(?=${MEMBER_JOIN}|$)`;
const LIST_OPENING_Y = new RegExp(String.raw`${LIST_OPENING}\s+`, 'dyiu');
const MEMBER_JOIN_Y = new RegExp(MEMBER_JOIN, 'dyiu');
const CLAUSE_HEAD_Y = new RegExp(CLAUSE_HEAD, 'dyiu');
const CLAUSE_SEP_G = new RegExp(CLAUSE_SEPARATOR, 'dgu');
const MAXIMAL_OBJECT_LIST = new RegExp(
    String.raw`${CLAUSE_HEAD}(?<object>(?:${LIST_OPENING}\s+)?${FULL_OBJECT_MEMBER}(?:${MEMBER_JOIN}${FULL_OBJECT_MEMBER})*)`,
    'dgiu'
);

function resetSubjectPatterns(): void {
    LIST_OPENING_Y.lastIndex = 0;
    MEMBER_JOIN_Y.lastIndex = 0;
    CLAUSE_HEAD_Y.lastIndex = 0;
    CLAUSE_SEP_G.lastIndex = 0;
    MAXIMAL_OBJECT_LIST.lastIndex = 0;
}

function pushUnseen(stack: number[], ends: readonly number[], failedMember: Uint8Array): void {
    for (let index = ends.length - 1; index >= 0; index--) {
        const end = ends[index];
        if (end !== undefined && failedMember[end] === 0) {
            stack.push(end);
        }
    }
}

/**
 * Matches an `OBJECT_LIST` starting at `start` that ends exactly at `prefix.length`, using
 * `objectMemberEnds` so multi-word members spanning `—or\n` match identically to the regex while
 * marking failed member starts in `failedMember` so repeated separator retries stay linear.
 */
function matchObjectListToEnd(prefix: string, start: number, failedMember: Uint8Array): number | null {
    CLAUSE_HEAD_Y.lastIndex = start;
    if (CLAUSE_HEAD_Y.exec(prefix) === null) {
        return null;
    }

    LIST_OPENING_Y.lastIndex = start;
    const opening = LIST_OPENING_Y.exec(prefix);
    const memberStart = opening === null ? start : opening.index + opening[0].length;

    const stack: number[] = [];
    pushUnseen(stack, objectMemberEnds(prefix, memberStart), failedMember);

    while (stack.length > 0) {
        const objEnd = stack.pop();
        if (objEnd === undefined) {
            break;
        }
        if (objEnd === prefix.length) {
            return start;
        }
        if (failedMember[objEnd] !== 0) {
            continue;
        }
        failedMember[objEnd] = 1;
        MEMBER_JOIN_Y.lastIndex = objEnd;
        const join = MEMBER_JOIN_Y.exec(prefix);
        if (join !== null) {
            pushUnseen(stack, objectMemberEnds(prefix, join.index + join[0].length), failedMember);
        }
    }

    return null;
}

// Probe inner separators embedded inside the matched `OBJECT_WORD+` run (e.g. `tighter—the a`).
function probeInnerSeparators(
    prefix: string,
    matchStart: number,
    matchEnd: number,
    failedMember: Uint8Array
): number | null {
    CLAUSE_SEP_G.lastIndex = matchStart + 1;
    for (let sep = CLAUSE_SEP_G.exec(prefix); sep !== null && sep.index < matchEnd; sep = CLAUSE_SEP_G.exec(prefix)) {
        let candidate = sep.index + sep[0].length;
        while (candidate < prefix.length && /\s/u.test(prefix[candidate] ?? '')) {
            candidate++;
        }
        if (candidate < prefix.length && failedMember[candidate] === 0) {
            if (matchObjectListToEnd(prefix, candidate, failedMember) !== null) {
                return candidate;
            }
        }
    }
    return null;
}

/**
 * Finds the leftmost `CLAUSE_HEAD` in `prefix` from `searchStart` whose `OBJECT_LIST` ends
 * exactly at `prefix.length`, also probing inner `CLAUSE_SEPARATOR` boundaries swallowed by `WORD_CHARACTER+`.
 */
function findSubjectStart(prefix: string, searchStart: number, failedMember: Uint8Array): number | null {
    MAXIMAL_OBJECT_LIST.lastIndex = searchStart;
    for (
        let subjectMatch = MAXIMAL_OBJECT_LIST.exec(prefix);
        subjectMatch !== null;
        subjectMatch = MAXIMAL_OBJECT_LIST.exec(prefix)
    ) {
        const matchStart = subjectMatch.index;
        const matchEnd = matchStart + subjectMatch[0].length;
        if (matchEnd === prefix.length) {
            return matchStart;
        }
        if (failedMember[matchStart] === 0 && matchObjectListToEnd(prefix, matchStart, failedMember) !== null) {
            return matchStart;
        }
        const innerStart = probeInnerSeparators(prefix, matchStart, matchEnd, failedMember);
        if (innerStart !== null) {
            return innerStart;
        }
        failedMember[matchStart] = 1;
    }
    return null;
}

function joinModalHoldMatch(masked: string, subjectStart: number, modalMatch: RegExpExecArray): RegExpExecArray {
    const subjectEnd = modalMatch.index;
    const modalEnd = subjectEnd + modalMatch[0].length;
    const subjectObject = masked.slice(subjectStart, subjectEnd);

    modalMatch[0] = masked.slice(subjectStart, modalEnd);
    modalMatch.index = subjectStart;
    modalMatch.groups = { ...modalMatch.groups, object: subjectObject };

    if (modalMatch.indices !== undefined) {
        modalMatch.indices[0] = [subjectStart, modalEnd];
        modalMatch.indices.groups = {
            ...modalMatch.indices.groups,
            object: [subjectStart, subjectEnd],
        };
    }

    return modalMatch;
}

/**
 * Matches subject-led modal negation clauses in linear time by finding each modal negation head first,
 * scanning only the prefix since the previous boundary for a maximal object list ending at it, and
 * validating each candidate through `trim` before advancing past it.
 */
export function createModalHoldMatcher(
    directionClause: string,
    trimForText: (masked: string) => (match: RegExpExecArray) => RegExpExecArray | null = () => (match) => match
): (masked: string) => RegExpExecArray[] {
    const modalHoldHead = new RegExp(String.raw`(?<!\s)\s+${MODAL_NEGATION}\s+${directionClause}`, 'dgiu');

    return (masked: string): RegExpExecArray[] => {
        const matches: RegExpExecArray[] = [];
        const failedMember = new Uint8Array(masked.length + 1);
        let searchStart = 0;
        let trim: ((match: RegExpExecArray) => RegExpExecArray | null) | undefined;

        modalHoldHead.lastIndex = 0;
        resetSubjectPatterns();

        try {
            for (
                let modalMatch = modalHoldHead.exec(masked);
                modalMatch !== null;
                modalMatch = modalHoldHead.exec(masked)
            ) {
                const modalIndex = modalMatch.index;
                const prefix = masked.slice(0, modalIndex);
                const subjectStart = findSubjectStart(prefix, searchStart, failedMember);

                if (subjectStart === null) {
                    searchStart = modalIndex;
                    continue;
                }

                trim ??= trimForText(masked);
                const valid = trim(joinModalHoldMatch(masked, subjectStart, modalMatch));
                if (valid === null) {
                    modalHoldHead.lastIndex = modalIndex + 1;
                    continue;
                }

                const validEnd = valid.index + valid[0].length;
                matches.push(valid);
                searchStart = validEnd;
                modalHoldHead.lastIndex = validEnd;
            }
        } finally {
            modalHoldHead.lastIndex = 0;
            resetSubjectPatterns();
        }

        return matches;
    };
}
