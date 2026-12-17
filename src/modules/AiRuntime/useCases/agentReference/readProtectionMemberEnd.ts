import { STAY_VERB } from './readProtectionSlots';
import { refinementProtectionForms } from './refinementProtectionForms';

const TRAILING_HELD_STATE = new RegExp(
    String.raw`(?:\s+${STAY_VERB})?\s+${refinementProtectionForms.heldStatePhrase}\s*$`,
    'iu'
);

const TRAILING_STAY_VERB = new RegExp(String.raw`\s+${STAY_VERB}\s*$`, 'iu');

function readEndBefore(trailing: RegExp, masked: string, start: number, end: number): number {
    const match = trailing.exec(masked.slice(start, end));
    return match === null || masked.slice(start, start + match.index).trim() === '' ? end : start + match.index;
}

/**
 * Where a list member ends once the held state it closes on, with the stay verb before it, is read off its end
 * ("the drums locked" and "the drums stay locked" are "the drums"). A member with words after the held state,
 * or nothing but one, keeps its end.
 */
export function readMemberEnd(masked: string, start: number, end: number): number {
    return readEndBefore(TRAILING_HELD_STATE, masked, start, end);
}

/**
 * Where a slot's last member ends. The slot stops where its closer starts, so a stay verb the member carries
 * ("Bass stays" before "locked") stands directly before the closer and is read off.
 */
export function readLastMemberEnd(masked: string, start: number, end: number): number {
    return readEndBefore(TRAILING_STAY_VERB, masked, start, end);
}
