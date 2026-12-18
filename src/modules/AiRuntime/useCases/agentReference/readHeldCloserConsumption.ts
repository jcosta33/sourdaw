import { namesObject, ROLE_FAMILY_NAME } from './namesProtectionObject';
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

/**
 * Whether a named member that protected nothing leaves its held closer unread, even beside a marker. The one name an
 * instruction verb right before the member takes ("lower Vocals 3 dB") is that instruction's object, not a protection
 * member; a member naming several tracks ("Drums while Vocals") is no such object.
 */
function leavesHeldCloserUnread(input: {
    masked: string;
    range: Range;
    namesBoundToken: boolean;
    references: readonly Range[];
    readNothing: boolean;
}): boolean {
    const { masked, range, namesBoundToken, references, readNothing } = input;
    if (!readNothing || !namesBoundToken) {
        return false;
    }
    const namedCount = references.filter((ref) => ref.start >= range.start && ref.end <= range.end).length;
    const isInstructionObject = namedCount === 1 && followsInstructionVerb(masked, range.start, range.end);
    return !isInstructionObject;
}

/** The marks that end a clause before a stay slot; a comma that goes on into a list joiner ("Keys, then") does not. */
const CLAUSE_BOUNDARY = /[;:\n]|[.!?](?=\s|$)|,(?!\s*(?:and|or|then|plus|as\s+well\s+as|along\s+with)\b)/gu;
const ENDS_IN_LIST_JOINER = /(?:\b(?:and|or|then|plus|as\s+well\s+as|along\s+with)|[,&])\s*$/iu;
const FIRST_WORD = /^\s*(\p{L}+)/u;

const LEAD_WORD = /\p{L}+/gu;
const THEN_WORD = /^then$/iu;

/**
 * Whether `lead` is an ordinary instruction whose own objects the stay slot's first member follows: a non-causative
 * first verb and no list start inside it. The slot reader skips a member only after a `then` joiner or a causative
 * verb, so a `then` or any causative word in the lead ("lower Guitar 2 dB but Keys then Bass stay locked", "lower
 * Guitar 2 dB and let Keys then Bass stay locked") marks a skipped named member. A role family word is no exemption
 * either: a family cannot be counted as the instruction's single object ("lower the guitars but the Keys then the
 * drums stay locked").
 */
function isOrdinaryInstruction(lead: string): boolean {
    const verb = FIRST_WORD.exec(lead)?.[1] ?? '';
    if (CAUSATIVE_VERB.test(verb) || !protectionSlots.statesAction(lead)) {
        return false;
    }
    const words = lead.match(LEAD_WORD) ?? [];
    return !ROLE_FAMILY_NAME.test(lead) && !words.some((word) => THEN_WORD.test(word) || CAUSATIVE_VERB.test(word));
}

/**
 * Whether a stay slot's subject list starts mid-list: the slot reader starts it after a `then` joiner or a causative
 * verb, so a member named earlier in the clause ("Keys then Bass stay locked", "let the drums and the Keys stay
 * locked") is left out while the held closer counts as read. That is so when the text from the clause start up to the
 * first member that read something names a protection object and ends in a list joiner, unless it is an ordinary
 * instruction with a non-causative verb and no `then`, causative or role family word ("lower Vocals 3 dB and Bass
 * stays locked"), whose object is the instruction's own.
 */
function startsMidList(masked: string, slot: { lead: unknown; start: number }, memberStart: number): boolean {
    if (slot.lead !== null) {
        return false;
    }
    const boundary = Array.from(masked.slice(0, slot.start).matchAll(CLAUSE_BOUNDARY)).at(-1);
    const clauseStart = boundary === undefined ? 0 : boundary.index + boundary[0].length;
    const lead = masked.slice(clauseStart, memberStart);
    if (!ENDS_IN_LIST_JOINER.test(lead) || !namesObject(masked, clauseStart, memberStart)) {
        return false;
    }
    return !isOrdinaryInstruction(lead);
}

export const heldCloserConsumption = {
    consume: consumeClosers,
    followsInstructionVerb,
    leavesHeldCloserUnread,
    startsMidList,
} as const;
