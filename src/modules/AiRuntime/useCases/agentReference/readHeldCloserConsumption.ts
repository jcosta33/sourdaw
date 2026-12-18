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

export const heldCloserConsumption = { withhold: withholdHeldClosers, followsInstructionVerb } as const;
