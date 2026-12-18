import { protectionSlots, type Range } from './readProtectionSlots';
import { refinementProtectionForms } from './refinementProtectionForms';

const HELD_STATE_WORD = new RegExp(String.raw`\b(?:${refinementProtectionForms.heldStatePhrase})\b`, 'iu');

/**
 * The closers a slot consumes once held-state closers are held back: when a member of the slot names a project
 * track yet reads nothing ("the loud Vocals", "Vocals at -3 dB"), the held word closes that member as much as
 * any other, so consuming it would drop that member's protection silently. No held closer of the slot is then
 * consumed and the backstop refuses; a closer that is no held word ("alone", "unchanged") is consumed as before.
 */
function withholdHeldClosers(closers: readonly Range[], masked: string, namesTrackReadingNothing: boolean): Range[] {
    if (!namesTrackReadingNothing) {
        return [...closers];
    }
    return closers.filter((closer) => !HELD_STATE_WORD.test(masked.slice(closer.start, closer.end)));
}

const LAST_WORD = /(\p{L}+)\s*$/u;

/**
 * Whether the member that starts at `memberStart` is the object of an instruction verb right before it ("lower Vocals
 * 3 dB and Bass stays locked": the slot starts after `lower`, so its first member is the verb's object). That member
 * is an instruction clause, never a protection member, so reading nothing of it leaves no closer unread. The
 * verb is read by the slot reader's own action test.
 */
function followsInstructionVerb(masked: string, memberStart: number): boolean {
    const word = LAST_WORD.exec(masked.slice(0, memberStart))?.[1];
    return word !== undefined && protectionSlots.statesAction(`${word} x`);
}

export const heldCloserConsumption = { withhold: withholdHeldClosers, followsInstructionVerb } as const;
