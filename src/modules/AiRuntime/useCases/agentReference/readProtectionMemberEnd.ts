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
        const end = readMemberEnd(masked, start, separator.start, false);
        bounds.push({ start, end, afterThen, resetsOwner, stripped: { start: end, end: separator.start } });
        start = separator.end;
        afterThen ||= separator.continues;
        resetsOwner = separator.continues;
    }
    const lastEnd = readMemberEnd(masked, start, slot.end, true);
    bounds.push({ start, end: lastEnd, afterThen, resetsOwner, stripped: { start: lastEnd, end: slot.end } });
    return bounds;
}

export const protectionMemberRanges = { read: readMemberRanges } as const;
