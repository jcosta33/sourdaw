import { CLAUSE_STOP, LIST_JOIN, MEMBER_JOIN, OBJECT_MEMBER } from './constraintClauseWords';
import { UNMEASURED_COMPARATIVE } from './constraintDirections';
import { objectMemberEnds } from './objectMemberEnds';

/** Cheap non-nested prefix that flags a potential unmeasured list tail before running the iterative matcher. */
export const UNMEASURED_START = String.raw`${LIST_JOIN}(?:${OBJECT_MEMBER}|${UNMEASURED_COMPARATIVE})`;

const LIST_JOIN_Y = new RegExp(LIST_JOIN, 'dyiu');
const MEMBER_JOIN_Y = new RegExp(MEMBER_JOIN, 'dyiu');
const SPACE_Y = /\s+/duy;
const UNMEASURED_CMP_Y = new RegExp(UNMEASURED_COMPARATIVE, 'dyiu');
const CLAUSE_STOP_Y = new RegExp(CLAUSE_STOP, 'dyiu');

type Mode = 0 | 1 | 2;
type Frame = { pos: number; mode: Mode; expanded: boolean };
type MatcherState = { text: string; stack: Frame[]; failed: Uint8Array };

function execAt(pattern: RegExp, text: string, pos: number): number | null {
    pattern.lastIndex = pos;
    const match = pattern.exec(text);
    return match === null ? null : match.index + match[0].length;
}

function resetPatterns(): void {
    LIST_JOIN_Y.lastIndex = 0;
    MEMBER_JOIN_Y.lastIndex = 0;
    SPACE_Y.lastIndex = 0;
    UNMEASURED_CMP_Y.lastIndex = 0;
    CLAUSE_STOP_Y.lastIndex = 0;
}

function isFailed(failed: Uint8Array, pos: number, mode: Mode): boolean {
    const bits = failed[pos];
    return bits !== undefined && (bits & (1 << mode)) !== 0;
}

function pushIfUnseen(state: MatcherState, pos: number, mode: Mode): void {
    if (!isFailed(state.failed, pos, mode)) {
        state.stack.push({ pos, mode, expanded: false });
    }
}

function pushUnseenObjectEnds(state: MatcherState, pos: number): void {
    const objEnds = objectMemberEnds(state.text, pos);
    for (let index = objEnds.length - 1; index >= 0; index--) {
        const objEnd = objEnds[index];
        if (objEnd !== undefined) {
            pushIfUnseen(state, objEnd, 2);
        }
    }
}

function expandFrame(state: MatcherState, pos: number, mode: Mode): void {
    if (mode === 0) {
        const joinEnd = execAt(LIST_JOIN_Y, state.text, pos);
        if (joinEnd !== null) {
            pushIfUnseen(state, joinEnd, 1);
        }
        return;
    }
    if (mode === 1) {
        const cmpEnd = execAt(UNMEASURED_CMP_Y, state.text, pos);
        if (cmpEnd !== null) {
            pushIfUnseen(state, cmpEnd, 0);
        }
        pushUnseenObjectEnds(state, pos);
        return;
    }
    const spEnd = execAt(SPACE_Y, state.text, pos);
    if (spEnd !== null) {
        const cmpEnd = execAt(UNMEASURED_CMP_Y, state.text, spEnd);
        if (cmpEnd !== null) {
            pushIfUnseen(state, cmpEnd, 0);
        }
    }
    const joinEnd = execAt(MEMBER_JOIN_Y, state.text, pos);
    if (joinEnd !== null) {
        pushUnseenObjectEnds(state, joinEnd);
    }
}

/**
 * Creates a memoized iterative matcher for `(?:LIST_JOIN (?:OBJECT_MEMBERS \s+)? UNMEASURED_COMPARATIVE)+ (?=CLAUSE_STOP)`
 * over one immutable `text`, sharing its 3-state failure bitset across every call on that `text`.
 */
export function createUnmeasuredMatcher(text: string): (start: number) => number | null {
    const failed = new Uint8Array(text.length + 1);

    return (start: number): number | null => {
        try {
            const firstJoinEnd = execAt(LIST_JOIN_Y, text, start);
            if (firstJoinEnd === null || isFailed(failed, firstJoinEnd, 1)) {
                return null;
            }
            const state: MatcherState = { text, stack: [{ pos: firstJoinEnd, mode: 1, expanded: false }], failed };

            while (state.stack.length > 0) {
                const frame = state.stack.pop();
                if (frame === undefined) {
                    break;
                }
                const { pos, mode, expanded } = frame;
                if (expanded) {
                    if (mode === 0 && execAt(CLAUSE_STOP_Y, text, pos) !== null) {
                        return pos;
                    }
                    failed[pos] = (failed[pos] ?? 0) | (1 << mode);
                    continue;
                }
                if (isFailed(failed, pos, mode)) {
                    continue;
                }
                state.stack.push({ pos, mode, expanded: true });
                expandFrame(state, pos, mode);
            }
            return null;
        } finally {
            resetPatterns();
        }
    };
}
