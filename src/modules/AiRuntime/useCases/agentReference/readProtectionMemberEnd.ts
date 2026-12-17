import { CLOSER_WORDS, FILLER_WORDS, STAY_VERB } from './readProtectionSlots';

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
export function readMemberEnd(masked: string, start: number, end: number, isLast: boolean): number {
    const match = (isLast ? TRAILING_STAY_VERB : TRAILING_CLOSER).exec(masked.slice(start, end));
    return match === null || masked.slice(start, start + match.index).trim() === '' ? end : start + match.index;
}
