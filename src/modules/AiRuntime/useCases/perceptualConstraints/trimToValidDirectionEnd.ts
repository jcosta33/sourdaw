import { ANY, LIST_JOIN } from './constraintClauseWords';
import { DIRECTION } from './constraintDirections';

const DIRECTION_Y = new RegExp(DIRECTION, 'dyiu');
const DIR_STEP_Y = new RegExp(String.raw`${LIST_JOIN}(?:${ANY}\s+)?${DIRECTION}`, 'dyiu');

type EndPredicate = (text: string, end: number) => boolean;
type DirectionGroup = 'direction' | 'trailing';

function execAt(pattern: RegExp, text: string, pos: number): number | null {
    pattern.lastIndex = pos;
    const match = pattern.exec(text);
    return match === null ? null : match.index + match[0].length;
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

function directionGroupOf(match: RegExpExecArray): DirectionGroup | null {
    if (match.groups?.direction !== undefined) {
        return 'direction';
    }
    if (match.groups?.trailing !== undefined) {
        return 'trailing';
    }
    return null;
}

function trimGroupEnd(
    match: RegExpExecArray,
    text: string,
    groupName: DirectionGroup,
    isValidEnd: EndPredicate
): RegExpExecArray | null {
    const groupSpan = match.indices?.groups?.[groupName];
    if (groupSpan === undefined || groupSpan[1] !== match.index + match[0].length) {
        return null;
    }
    const ends = directionPrefixEnds(text, groupSpan[0], groupSpan[1]);
    for (let index = ends.length - 2; index >= 0; index--) {
        const newEnd = ends[index];
        if (newEnd === undefined || !isValidEnd(text, newEnd)) {
            continue;
        }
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
    return null;
}

function trimToUnmeasuredEnd(match: RegExpExecArray, text: string, isValidEnd: EndPredicate): RegExpExecArray | null {
    const unmeasuredSpan = match.indices?.groups?.unmeasured;
    if (unmeasuredSpan === undefined || !isValidEnd(text, unmeasuredSpan[1])) {
        return null;
    }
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

/**
 * Accepts `match` if its end satisfies `isValidEnd`, or backtracks trailing items from its `direction`
 * or `trailing` list until a prefix satisfies `isValidEnd`. Returns `null` when no prefix does.
 */
export function trimToValidDirectionEnd(
    match: RegExpExecArray,
    text: string,
    isValidEnd: EndPredicate
): RegExpExecArray | null {
    if (isValidEnd(text, match.index + match[0].length)) {
        return match;
    }
    const groupName = directionGroupOf(match);
    if (groupName === null) {
        return null;
    }
    const trimmed = trimGroupEnd(match, text, groupName, isValidEnd);
    if (trimmed !== null) {
        return trimmed;
    }
    return groupName === 'trailing' ? trimToUnmeasuredEnd(match, text, isValidEnd) : null;
}
