import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { namesObject, ROLE_FAMILY_NAME } from './namesProtectionObject';
import { protectionSlots, type Range } from './readProtectionSlots';
import { refinementProtectionForms } from './refinementProtectionForms';

const HELD_STATE_WORD = new RegExp(String.raw`\b(?:${refinementProtectionForms.heldStatePhrase})\b`, 'iu');

/**
 * The closers a slot consumes once held-state closers are held back: when `namedMemberUnread` is set, the held word
 * may close a member nobody read, so consuming it would drop that member's protection silently. The flag is set by a
 * member naming a project track yet reading nothing ("the loud Vocals", "Vocals at -3 dB"), a content-word member, a
 * role family member that reads nothing, a member led by a control word, and the leading-control, skipped-stretch and
 * lead-stretch rules. No held closer of the slot is then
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
 * closer counts as read only when no member holding a content word read nothing, else none of the slot's is consumed.
 */
function consumeClosers(
    slot: { closerRange: Range | null; headlessVerbless?: boolean },
    reading: { strippedClosers: readonly Range[]; lastMemberRead: boolean; namedMemberUnread: boolean },
    slotProtectsNothing: boolean,
    masked: string
): { consumed: Range[]; withheld: Range[] } {
    if (slot.closerRange === null || slotProtectsNothing) {
        return { consumed: [], withheld: [] };
    }
    const closers = reading.lastMemberRead ? [slot.closerRange, ...reading.strippedClosers] : reading.strippedClosers;
    return withholdHeldClosers(closers, masked, reading.namedMemberUnread && slot.headlessVerbless !== true);
}

const LAST_WORD = /(\p{L}+)\s*$/u;

/**
 * Causative verbs in every form. After one ("make the loud Vocals and Bass stay locked") the whole list is the subject
 * of the stay verb, not the verb's object, so no member of it is an instruction clause.
 */
export const CAUSATIVE_VERB =
    /^(?:make|makes|made|making|set|sets|setting|let|lets|letting|have|has|had|having|get|gets|got|getting)$/iu;

/** The courtesy and joiner words the action test strips from the start of a text before it reads the verb. */
const LEADING_CONNECTIVES = /^\W*(?:(?:and|or|then|plus|but|so|please|ok|okay|also|now|just)\b\W*)*/iu;

/**
 * Whether the member's own text opens with a causative verb, past the connectives the action test strips, or states an
 * action by itself ("please make sure Keys", "make Keys"). Such a member is a stay verb's subject or a clause of its own,
 * never an instruction's object, whatever precedes it.
 */
function opensClauseOfItsOwn(member: string): boolean {
    const firstWord = FIRST_WORD.exec(member.replace(LEADING_CONNECTIVES, ''))?.[1] ?? '';
    return CAUSATIVE_VERB.test(firstWord) || protectionSlots.statesAction(member);
}

/**
 * Whether the member spanning `memberStart` to `memberEnd` is the object of an instruction verb right before it ("lower
 * Vocals 3 dB and Bass stays locked": the slot starts after `lower`, so its first member is the verb's object). That
 * member is an instruction clause, never a protection member, so reading nothing of it leaves no closer unread. The
 * slot reader's own action test reads the verb together with the member it takes, so the text it reads is real. A member
 * that itself opens with a causative or states an action ("please make sure Keys") is no such object. A member right
 * after a causative verb is the stay verb's subject, never its object ("make the loud Vocals and Bass stay locked"),
 * and that check is a backstop: the causative word in the stay clause's lead already refuses through
 * `leadStretchUnread`, and no prompt reaches this check alone.
 */
function followsInstructionVerb(masked: string, memberStart: number, memberEnd: number): boolean {
    const lastWord = LAST_WORD.exec(masked.slice(0, memberStart));
    if (lastWord === null) {
        return false;
    }
    const word = lastWord[1];
    if (word === undefined || CAUSATIVE_VERB.test(word)) {
        return false;
    }
    if (opensClauseOfItsOwn(masked.slice(memberStart, memberEnd))) {
        return false;
    }
    return protectionSlots.statesAction(masked.slice(lastWord.index, memberEnd));
}

/**
 * The words a skipped stretch or a member may hold without naming anything: articles and determiners, list joiners and
 * conjunctions, and the courtesy openers. The list is closed (any other word is content), and the longer phrases come
 * before the words they hold. `refinementCourtesy` lists whole clauses, not words, so no shared list fits.
 */
const NO_CONTENT_WORDS = String.raw`as\s+well\s+as|along\s+with|together\s+with|the|an?|and|or|then|plus|but|so|because|while|whilst|with|please|ok|okay|also|now|just`;
const NO_CONTENT = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${NO_CONTENT_WORDS})(?![\p{L}\p{N}])|&`, 'giu');
const CONTENT_CHARACTER = new RegExp(String.raw`[\p{L}\p{N}${PROJECT_REFERENCE_MASK_GLYPH}]`, 'u');

/** Whether the text holds a word outside the closed list, a masked project name or a number. */
function holdsContentWord(text: string): boolean {
    return CONTENT_CHARACTER.test(text.replaceAll(NO_CONTENT, ' '));
}

/**
 * Whether a member that protected nothing leaves its held closer unread, even beside a marker: any member holding a
 * content word ("all tracks", "the rest", "these", "the mix", "the loud Vocals") is dropped silently once a member
 * beside it reads and consumes the closer. The one name an instruction verb right before the member takes ("lower
 * Vocals 3 dB") is that instruction's object, not a protection member; a member naming several tracks ("Drums while
 * Vocals") or a role family, which takes the whole family ("lower the drums"), is no such object.
 */
function leavesHeldCloserUnread(input: {
    masked: string;
    range: Range;
    namesBoundToken: boolean;
    references: readonly Range[];
    readNothing: boolean;
}): boolean {
    const { masked, range, namesBoundToken, references, readNothing } = input;
    if (!readNothing) {
        return false;
    }
    const namedCount = references.filter((ref) => ref.start >= range.start && ref.end <= range.end).length;
    if (namesBoundToken && namedCount === 1 && followsInstructionVerb(masked, range.start, range.end)) {
        return false;
    }
    return (
        namesBoundToken ||
        namesObject(masked, range.start, range.end) ||
        holdsContentWord(masked.slice(range.start, range.end))
    );
}

/**
 * Whether a member that leads with a control word before its owner ("mute Keys", "pan Keys", "the pan Keys": no `of`,
 * the owner not first) leaves its held closer unread. Such a member states an action or an unreadable form, not the
 * control of an owner, so what it reads protects no object whole and its held closer would count as read by default;
 * when it names a protection object, that object is dropped silently, so its held closers are withheld.
 */
function leavesHeldCloserUnreadForLeadingControl(
    masked: string,
    range: Range,
    member: { kind: string; controls: readonly string[]; complete: boolean }
): boolean {
    const leadsWithControl = member.kind === 'bound' && member.controls.length > 0 && !member.complete;
    return leadsWithControl && namesObject(masked, range.start, range.end);
}

const FIRST_WORD = /^\s*(\p{L}+)/u;

const LEAD_WORD = /\p{L}+/gu;
const THEN_WORD = /^then$/iu;

/**
 * Whether `lead` is an ordinary instruction whose own objects the stay slot's first member follows: a non-causative
 * first verb and no list start inside it. The slot reader starts its subject list after the last instruction verb or
 * causative, so a `then` or any causative word before that point stays in the lead and marks a named member the list
 * left out ("lower Guitar then raise Keys and Bass stays locked", "lower Guitar and make Keys and Bass stay locked").
 * A role family word is no exemption either: a family cannot be counted as the instruction's single object ("lower
 * the guitars and lower Keys and Bass stays locked"). A `then` cut inside the slot itself is no such case: it reports
 * a skipped stretch, which `skippedStretchUnread` judges before this runs ("lower Guitar 2 dB but Keys then Bass stay
 * locked"), so only the examples above reach this function.
 */
function isOrdinaryInstruction(lead: string): boolean {
    const verb = FIRST_WORD.exec(lead)?.[1] ?? '';
    if (CAUSATIVE_VERB.test(verb) || !protectionSlots.statesAction(lead)) {
        return false;
    }
    const words = lead.match(LEAD_WORD) ?? [];
    return !ROLE_FAMILY_NAME.test(lead) && !words.some((word) => THEN_WORD.test(word) || CAUSATIVE_VERB.test(word));
}

/** The marks that end a sentence: a lead never reaches back past one, and an ellipsis ends none. */
const HARD_BOUNDARY = /[;:\n]|[!?](?=\s|$)|(?<!\.)\.(?=\s|$)/gu;
/** The joiners and courtesy words an instruction may open with; unlike the action test's, it leaves a masked name be. */
const LEADING_JOINERS =
    /^[\s,]*(?:(?:and|or|then|plus|but|so|because|while|whilst|please|ok|okay|also|now|just)\b[\s,]*)*/iu;

/** Where the lead of a clause opening at `clauseStart` begins: right after the last hard boundary before it. */
function readLeadStart(masked: string, clauseStart: number): number {
    const boundaries = Array.from(masked.matchAll(HARD_BOUNDARY)).filter(
        (match) => match.index + match[0].length <= clauseStart
    );
    const last = boundaries.at(-1);
    return last === undefined ? 0 : last.index + last[0].length;
}

/** The quoted text the quote scan blanked: every stretch of positions where the scanned text differs from the prompt. */
function readQuotedRanges(prompt: string, scanned: string): Range[] {
    const ranges: Range[] = [];
    for (let index = 0; index < prompt.length; index += 1) {
        if (scanned[index] === prompt[index]) {
            continue;
        }
        const last = ranges.at(-1);
        if (last?.end === index) {
            last.end = index + 1;
        } else {
            ranges.push({ start: index, end: index + 1 });
        }
    }
    return ranges;
}

/** Whether `inner` lies wholly inside one of `outer`. */
function isCoveredBy(inner: Range, outer: readonly Range[]): boolean {
    return outer.some((range) => range.start <= inner.start && inner.end <= range.end);
}

/** The stretch's text with every character an earlier slot read blanked, so offsets keep their place. */
function blankReadRanges(masked: string, stretch: Range, readByEarlierSlots: readonly Range[]): string {
    // Split by UTF16 unit, as every offset here is one.
    const characters = masked.slice(stretch.start, stretch.end).split('');
    for (const range of readByEarlierSlots) {
        for (let index = Math.max(range.start, stretch.start); index < Math.min(range.end, stretch.end); index += 1) {
            characters[index - stretch.start] = ' ';
        }
    }
    return characters.join('');
}

/**
 * Whether the stretch holds a content word: any word outside the closed list, a masked project name, a quotation
 * (its text is blanked in `masked`) or a number. What an earlier slot read is blanked first, so it holds none.
 */
function holdsContent(
    masked: string,
    stretch: Range,
    quoted: readonly Range[],
    readByEarlierSlots: readonly Range[]
): boolean {
    const hasUnreadQuotation = quoted.some(
        (range) => range.start < stretch.end && range.end > stretch.start && !isCoveredBy(range, readByEarlierSlots)
    );
    if (hasUnreadQuotation) {
        return true;
    }
    return holdsContentWord(blankReadRanges(masked, stretch, readByEarlierSlots));
}

/**
 * Whether the stretch a stay slot's subject reading skipped (before a `then` cut, or up to a `with` or `together with`)
 * holds any content word outside every clause an earlier slot read. The slot reader starts the subject list after it
 * and the held closer would count as read, so the closer is withheld. Only a clause an earlier slot read is exempt
 * ("keep Drums locked then Bass stays locked"); an instruction's own words are no exemption, an accepted fail-safe.
 */
function skippedStretchUnread(
    input: { slot: { lead: unknown; skipped: Range | null; headlessVerbless?: boolean }; masked: string },
    quoted: readonly Range[],
    readByEarlierSlots: readonly Range[]
): boolean {
    const { slot, masked } = input;
    if (slot.lead !== null || slot.skipped === null || slot.headlessVerbless === true) {
        return false;
    }
    return holdsContent(masked, slot.skipped, quoted, readByEarlierSlots);
}

/**
 * Whether the lead of a headless stay slot that reported no skip leaves a named member out of its subject list. The slot
 * reader starts the list after an instruction verb, a causative or a `then`, so text there ("Bass and lower Keys stay
 * locked") is no subject while the held closer counts as read. The lead runs from the start of the earliest piece
 * reachable behind the slot (across `then`, `but`, `so` and `because` cuts and blank pieces, never a hard boundary) up
 * to the slot's first member that read something. It refuses when it holds a content word outside what earlier slots
 * read, unless what remains is an ordinary instruction whose own objects those words are ("lower Vocals 3 dB and Bass
 * stays locked"). A slot that skipped a stretch is judged by `skippedStretchUnread`, with no such exemption.
 */
function leadStretchUnread(
    input: {
        slot: {
            lead: unknown;
            skipped: Range | null;
            clause: Range;
            closerRange: Range | null;
            letOpened?: boolean;
            headlessVerbless?: boolean;
        };
        masked: string;
        firstMemberStart: number | undefined;
    },
    quoted: readonly Range[],
    readByEarlierSlots: readonly Range[]
): boolean {
    const { slot, masked, firstMemberStart } = input;
    if (
        slot.lead !== null ||
        slot.skipped !== null ||
        firstMemberStart === undefined ||
        slot.headlessVerbless === true
    ) {
        return false;
    }
    const leadEnd =
        slot.letOpened === true || (slot.closerRange !== null && slot.closerRange.end <= firstMemberStart)
            ? slot.clause.start
            : firstMemberStart;
    const lead = { start: readLeadStart(masked, slot.clause.start), end: leadEnd };
    if (!holdsContent(masked, lead, quoted, readByEarlierSlots)) {
        return false;
    }
    const remainder = blankReadRanges(masked, lead, readByEarlierSlots).replace(LEADING_JOINERS, '');
    return !isOrdinaryInstruction(remainder);
}

/**
 * Reads the slots in order. `record` withholds a slot's held closers when its skipped stretch holds a content word
 * outside the clauses of the slots before it, then keeps the clause of the slot when it read something and is a closed
 * protection (`strict`: a closing word closed it, or it is a prohibition or carve-out). An unclosed "keep Keys" protects
 * nothing, so exempting it would drop Keys silently. The whole clause is kept, not only its member ranges: its
 * protection verb and held word ("keep Drums locked") are no content either. The kept range runs from the clause
 * start through the slot's closer (a prohibition with no closer keeps through its last member read, a carve-out nothing),
 * never the whole clause: unread text after a non-held closer ("keep Drums alone, Keys") stays content.
 */
function createSkippedStretchReader(prompt: string, scanned: string, masked: string) {
    const quoted = readQuotedRanges(prompt, scanned);
    const readByEarlierSlots: Range[] = [];
    return {
        record(
            slot: {
                lead: unknown;
                skipped: Range | null;
                clause: Range;
                closerRange: Range | null;
                strict: boolean;
                letOpened?: boolean;
                headlessVerbless?: boolean;
            },
            reading: { namedMemberUnread: boolean; readRanges: readonly Range[] }
        ): void {
            const firstMemberStart = reading.readRanges[0]?.start;
            reading.namedMemberUnread ||=
                skippedStretchUnread({ slot, masked }, quoted, readByEarlierSlots) ||
                leadStretchUnread({ slot, masked, firstMemberStart }, quoted, readByEarlierSlots);
            // A carve-out member is exempted from protection, not protected, so it exempts nothing.
            if (slot.lead === 'carve-out' || !slot.strict || reading.readRanges.length === 0) {
                return;
            }
            // Only up to the closer: text after a non-held closer ("alone, Keys") is unread, never exempt. With no
            // closer (a prohibition) the clause runs on into the next slot's skipped stretch, so only its last member
            // read is exempt.
            const lastReadEnd = Math.max(...reading.readRanges.map((range) => range.end));
            readByEarlierSlots.push({
                start: slot.clause.start,
                end: slot.closerRange?.end ?? lastReadEnd,
            });
        },
    };
}

export const heldCloserConsumption = {
    consume: consumeClosers,
    followsInstructionVerb,
    leavesHeldCloserUnread,
    leavesHeldCloserUnreadForLeadingControl,
    leadStart: readLeadStart,
    skippedStretches: createSkippedStretchReader,
} as const;
