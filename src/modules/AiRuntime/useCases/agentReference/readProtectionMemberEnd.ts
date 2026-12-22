import { CLOSER_WORDS, FILLER_WORDS, MEMBER_SEPARATOR, STAY_VERB, type Range, type Slot } from './readProtectionSlots';

/**
 * A closer, with the stay verb before it and the filler after it, that a member of a list ends on
 * ("the drums stay locked", "the drums locked please").
 */
const TRAILING_CLOSER = new RegExp(
    String.raw`(?:\s+${STAY_VERB})?\s+(?:${CLOSER_WORDS})(?:[\s,]+(?:${FILLER_WORDS}))*\s*$`,
    'iu'
);
const TRAILING_STAY_VERB = new RegExp(String.raw`\s+${STAY_VERB}\s*$`, 'iu');
const COURTESY_WORDS = String.raw`${FILLER_WORDS}|ok|okay`;
const TRAILING_COURTESY = new RegExp(String.raw`(?<![^\s,])(?:(?:${COURTESY_WORDS})(?![^\s,])[\s,]*)+$`, 'iu');

/**
 * Where a list member ends once the closer it ends on, with the stay verb before it, is read off its end
 * ("the drums locked" and "the drums stay unchanged" are "the drums"). A member with words after the closer, or
 * nothing but one, keeps its end. The slot's last member stops where its closer starts, so only a stay verb
 * stands before that end ("Bass stays" before "locked").
 */
function readMemberEnd(masked: string, start: number, end: number, isLast: boolean): number {
    const match = (isLast ? TRAILING_STAY_VERB : TRAILING_CLOSER).exec(masked.slice(start, end));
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

/** Split the original UTF16 slot at list members, retaining then boundaries that reset control ownership. */
function readMemberRanges(masked: string, slot: Slot): MemberRange[] {
    const separators = [
        ...Array.from(masked.slice(slot.start, slot.end).matchAll(MEMBER_SEPARATOR), (separator) => ({
            start: slot.start + separator.index,
            end: slot.start + separator.index + separator[0].length,
            continues: false,
        })),
        ...slot.memberSeparators
            .filter((separator) => separator.start >= slot.start && separator.end <= slot.end)
            .map((separator) => ({ ...separator, continues: true })),
    ].toSorted((left, right) => left.start - right.start);
    const bounds: MemberRange[] = [];
    let start = slot.start;
    let afterThen = false;
    let resetsOwner = false;
    for (const separator of separators) {
        const closerStart = readMemberEnd(masked, start, separator.start, false);
        const end = readCourtesyEnd(masked, start, closerStart);
        bounds.push({ start, end, afterThen, resetsOwner, stripped: { start: closerStart, end: separator.start } });
        start = separator.end;
        afterThen ||= separator.continues;
        resetsOwner = separator.continues;
    }
    const lastCloserStart = readMemberEnd(masked, start, slot.end, true);
    const lastEnd = readCourtesyEnd(masked, start, lastCloserStart);
    bounds.push({ start, end: lastEnd, afterThen, resetsOwner, stripped: { start: lastCloserStart, end: slot.end } });
    const members = bounds.filter((range) => !findTrailingCourtesy(masked.slice(range.start, range.end))?.isWholeText);
    return members.length === 0 ? bounds : members;
}

export const protectionMemberRanges = { read: readMemberRanges } as const;
