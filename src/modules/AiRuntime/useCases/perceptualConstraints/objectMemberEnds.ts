import { DETERMINER, NON_DET_OBJECT_MEMBER, OBJECT_WORD } from './constraintClauseWords';

const DET_Y = new RegExp(DETERMINER, 'dyiu');
const OBJECT_WORD_Y = new RegExp(OBJECT_WORD, 'dyiu');
const NON_DET_OBJECT_MEMBER_Y = new RegExp(NON_DET_OBJECT_MEMBER, 'dyiu');
const SPACE_Y = /\s+/duy;
const WORD_SPLIT_CHARS = new Set(['&', '—']);

function execAt(pattern: RegExp, text: string, pos: number): number | null {
    pattern.lastIndex = pos;
    const match = pattern.exec(text);
    return match === null ? null : match.index + match[0].length;
}

function resetPatterns(): void {
    DET_Y.lastIndex = 0;
    OBJECT_WORD_Y.lastIndex = 0;
    NON_DET_OBJECT_MEMBER_Y.lastIndex = 0;
    SPACE_Y.lastIndex = 0;
}

function collectWordSplitEnds(text: string, start: number, wordEnd: number): number[] {
    const splits: number[] = [];
    for (let index = wordEnd - 1; index > start; index--) {
        const char = text[index];
        if (char !== undefined && WORD_SPLIT_CHARS.has(char)) {
            splits.push(index);
        }
    }
    return splits;
}

function collectDetWordEnds(text: string, detEnd: number): number[] {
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
    for (let index = splitGroups.length - 1; index >= 0; index--) {
        const group = splitGroups[index];
        if (group !== undefined) {
            wordEnds.push(...group);
        }
    }
    return wordEnds;
}

/**
 * Valid end offsets of an `OBJECT_MEMBER` at `pos` in exact ECMAScript backtracking order:
 * lazy word counts `k=1, k=2, k=3` first, then word-internal `&`/`—` splits unwinding from `k=3` down to `k=1`.
 */
export function objectMemberEnds(text: string, pos: number): number[] {
    try {
        const detEnd = execAt(DET_Y, text, pos);
        if (detEnd !== null) {
            const wordEnds = collectDetWordEnds(text, detEnd);
            if (wordEnds.length > 0) {
                return wordEnds;
            }
        }
        const nonDetEnd = execAt(NON_DET_OBJECT_MEMBER_Y, text, pos);
        return nonDetEnd === null ? [] : [nonDetEnd];
    } finally {
        resetPatterns();
    }
}
