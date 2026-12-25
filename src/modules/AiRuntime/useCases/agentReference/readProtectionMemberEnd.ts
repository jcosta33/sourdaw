import {
    CLOSER_WORDS,
    FILLER_WORDS,
    INTENSIFIER_WORDS,
    MEMBER_SEPARATOR,
    STAY_VERB,
    type Range,
    type Slot,
} from './readProtectionSlots';

/**
 * A closer, with the stay verb and intensifier before it and the filler after it, that a member of a list ends on
 * ("the drums stay locked", "the drums completely unchanged", "the drums locked please").
 */
const TRAILING_CLOSER = new RegExp(
    String.raw`(?:\s+${STAY_VERB})?(?:\s+${INTENSIFIER_WORDS})?\s+(?:${CLOSER_WORDS})(?:[\s,]+(?:${FILLER_WORDS}))*\s*$`,
    'iu'
);
const TRAILING_STAY_VERB = new RegExp(String.raw`\s+${STAY_VERB}\s*$`, 'iu');
const TRAILING_STAY_OR_INTENSIFIER = new RegExp(
    String.raw`(?:\s+${STAY_VERB}(?:\s+${INTENSIFIER_WORDS})?|\s+${INTENSIFIER_WORDS})\s*$`,
    'iu'
);
const STAY_OR_INTENSIFIER_ONLY = new RegExp(
    String.raw`^(?:${STAY_VERB}(?:\s+${INTENSIFIER_WORDS})?|${INTENSIFIER_WORDS})$`,
    'iu'
);
const PAREN_SEPARATOR = /[()]/gu;
const LEADING_PAREN_JOINER = /^\s*(?:(?:and|or|as\s+well\s+as|along\s+with|together\s+with|plus)\b\s*|&\s*)/iu;
const COURTESY_WORDS = String.raw`${FILLER_WORDS}|ok|okay`;
const TRAILING_COURTESY = new RegExp(String.raw`(?<![^\s,])(?:(?:${COURTESY_WORDS})(?![^\s,])[\s,]*)+$`, 'iu');

/**
 * Where a list member ends once the closer it ends on, with the stay verb and intensifier before it, is read off its
 * end ("the drums locked" and "the drums completely unchanged" are "the drums"). A member with words after the closer,
 * or nothing but one, keeps its end. The slot's last member stops where its closer starts, so only a stay verb and/or
 * intensifier (when a closer actually ended the slot) stands before that end ("Bass stays" before "locked",
 * "Drums exactly" before "as they are").
 */
function readMemberEnd(
    masked: string,
    start: number,
    end: number,
    options: { isLast: boolean; hasCloser: boolean }
): number {
    let pattern = TRAILING_CLOSER;
    if (options.isLast) {
        pattern = options.hasCloser ? TRAILING_STAY_OR_INTENSIFIER : TRAILING_STAY_VERB;
    }
    const match = pattern.exec(masked.slice(start, end));
    return match === null || masked.slice(start, start + match.index).trim() === '' ? end : start + match.index;
}

/** Where the courtesy words the text ends on begin, and whether it holds nothing else. */
function findTrailingCourtesy(text: string): { index: number; isWholeText: boolean } | null {
    const match = TRAILING_COURTESY.exec(text);
    return match === null ? null : { index: match.index, isWholeText: text.slice(0, match.index).trim() === '' };
}

/** Where a member's words end once the courtesy words after them are read off ("the bass please" is "the bass"). */
function readCourtesyEnd(masked: string, start: number, end: number): number {
    const courtesy = findTrailingCourtesy(masked.slice(start, end));
    return courtesy === null || courtesy.isWholeText ? end : start + courtesy.index;
}

export type MemberRange = Range & { afterThen: boolean; resetsOwner: boolean; stripped: Range };

function readParenJoinerStart(masked: string, start: number, end: number, afterOpenParen: boolean): number {
    if (!afterOpenParen) {
        return start;
    }
    const match = LEADING_PAREN_JOINER.exec(masked.slice(start, end));
    if (match === null) {
        return start;
    }
    const nextStart = start + match[0].length;
    return masked.slice(nextStart, end).trim() === '' ? start : nextStart;
}

/** Split the original UTF16 slot at list members, retaining then boundaries that reset control ownership. */
function readMemberRanges(masked: string, slot: Slot): MemberRange[] {
    const hasCloser = slot.closer !== null;
    const separators = [
        ...Array.from(masked.slice(slot.start, slot.end).matchAll(MEMBER_SEPARATOR), (separator) => ({
            start: slot.start + separator.index,
            end: slot.start + separator.index + separator[0].length,
            continues: false,
            opensParen: false,
        })),
        ...Array.from(masked.slice(slot.start, slot.end).matchAll(PAREN_SEPARATOR), (separator) => ({
            start: slot.start + separator.index,
            end: slot.start + separator.index + separator[0].length,
            continues: false,
            opensParen: separator[0] === '(',
        })),
        ...slot.memberSeparators
            .filter((separator) => separator.start >= slot.start && separator.end <= slot.end)
            .map((separator) => ({ ...separator, continues: true, opensParen: false })),
    ].toSorted((left, right) => left.start - right.start);
    const bounds: MemberRange[] = [];
    let start = slot.start;
    let afterThen = false;
    let resetsOwner = false;
    let afterOpenParen = false;
    for (const separator of separators) {
        const memberStart = readParenJoinerStart(masked, start, separator.start, afterOpenParen);
        const closerStart = readMemberEnd(masked, memberStart, separator.start, { isLast: false, hasCloser });
        const end = readCourtesyEnd(masked, memberStart, closerStart);
        bounds.push({
            start: memberStart,
            end,
            afterThen,
            resetsOwner,
            stripped: { start: closerStart, end: separator.start },
        });
        start = separator.end;
        afterThen ||= separator.continues;
        resetsOwner = separator.continues;
        afterOpenParen = separator.opensParen;
    }
    const lastStart = readParenJoinerStart(masked, start, slot.end, afterOpenParen);
    const lastCloserStart = readMemberEnd(masked, lastStart, slot.end, { isLast: true, hasCloser });
    const lastEnd = readCourtesyEnd(masked, lastStart, lastCloserStart);
    bounds.push({
        start: lastStart,
        end: lastEnd,
        afterThen,
        resetsOwner,
        stripped: { start: lastCloserStart, end: slot.end },
    });
    const members = bounds.filter((range) => {
        const text = masked.slice(range.start, range.end);
        return text.trim() !== '' && !findTrailingCourtesy(text)?.isWholeText;
    });
    if (hasCloser) {
        while (members.length > 0) {
            const last = members.at(-1);
            if (last === undefined || !STAY_OR_INTENSIFIER_ONLY.test(masked.slice(last.start, last.end).trim())) {
                break;
            }
            members.pop();
        }
    }
    return members.length === 0 ? bounds : members;
}

export const protectionMemberRanges = { read: readMemberRanges } as const;
