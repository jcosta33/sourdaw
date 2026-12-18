import { protectionSlots, type Range } from './readProtectionSlots';
import { refinementProtectionForms } from './refinementProtectionForms';

const HELD_STATE_WORD = new RegExp(String.raw`\b(?:${refinementProtectionForms.heldStatePhrase})\b`, 'iu');

/**
 * The closers a slot consumes once held-state closers are held back: when a member of the slot names a project
 * track yet reads nothing ("the loud Vocals", "Vocals at -3 dB"), the held word closes that member as much as
 * any other, so consuming it would drop that member's protection silently. No held closer of the slot is then
 * consumed and the backstop refuses; a closer that is no held word ("alone", "unchanged") is consumed as before. The
 * withheld closers are returned too: each closes a protection clause that names a track, so the backstop reports it
 * with no exemption applying.
 */
function withholdHeldClosers(
    closers: readonly Range[],
    masked: string,
    namesTrackReadingNothing: boolean
): { consumed: Range[]; withheld: Range[] } {
    if (!namesTrackReadingNothing) {
        return { consumed: [...closers], withheld: [] };
    }
    function isHeld(closer: Range): boolean {
        return HELD_STATE_WORD.test(masked.slice(closer.start, closer.end));
    }
    return { consumed: closers.filter((closer) => !isHeld(closer)), withheld: closers.filter(isHeld) };
}

/**
 * The closers a slot consumes: none unless a closing word closed it, and none when it protects nothing, so its held
 * word stays unread for the backstop to refuse. Otherwise the closers its members that read something shed, and the
 * slot's own closer only when its last member read something, since that member is the one the closer ends. A held
 * closer counts as read only when no member naming a track read nothing, else none of the slot's is consumed.
 */
function consumeClosers(
    slot: { closerRange: Range | null },
    reading: { strippedClosers: readonly Range[]; lastMemberRead: boolean; namedMemberUnread: boolean },
    slotProtectsNothing: boolean,
    masked: string
): { consumed: Range[]; withheld: Range[] } {
    if (slot.closerRange === null || slotProtectsNothing) {
        return { consumed: [], withheld: [] };
    }
    const closers = reading.lastMemberRead ? [slot.closerRange, ...reading.strippedClosers] : reading.strippedClosers;
    return withholdHeldClosers(closers, masked, reading.namedMemberUnread);
}

const LAST_WORD = /(\p{L}+)\s*$/u;

/**
 * Causative verbs in every form. After one ("make the loud Vocals and Bass stay locked") the whole list is the subject
 * of the stay verb, not the verb's object, so no member of it is an instruction clause.
 */
export const CAUSATIVE_VERB =
    /^(?:make|makes|made|making|set|sets|setting|let|lets|letting|have|has|had|having|get|gets|got|getting)$/iu;

/**
 * Whether the member spanning `memberStart` to `memberEnd` is the object of an instruction verb right before it ("lower
 * Vocals 3 dB and Bass stays locked": the slot starts after `lower`, so its first member is the verb's object). That
 * member is an instruction clause, never a protection member, so reading nothing of it leaves no closer unread. The
 * slot reader's own action test reads the verb together with the member it takes, so the text it reads is real.
 */
function followsInstructionVerb(masked: string, memberStart: number, memberEnd: number): boolean {
    const lastWord = LAST_WORD.exec(masked.slice(0, memberStart));
    if (lastWord === null || CAUSATIVE_VERB.test(lastWord[1])) {
        return false;
    }
    return protectionSlots.statesAction(masked.slice(lastWord.index, memberEnd));
}

export const heldCloserConsumption = { consume: consumeClosers, followsInstructionVerb } as const;
