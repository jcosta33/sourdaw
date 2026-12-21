import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import {
    CONNECTIVE_WORDS,
    CONTROL_WORDS,
    protectionObjectForms,
    REST_OF_MIX,
    SKIP_VERBS,
    STATE_TOGGLE_VERBS,
} from './protectionObjectForms';
import { statesSelectionPhrase } from './protectionSelectionPhrases';
import { protectionSlotContext } from './readProtectionSlotContext';
import { readRoleFamilyProtection } from './readRoleFamilyProtection';
import { trackPositions } from './readTrackPosition';
import { refinementProtectionForms } from './refinementProtectionForms';

/** Where an explicit protection clause sits in a request: the references it protects and how it was closed. */

/** The one definition of a protection verb, shared with the clip reader so the two cannot drift apart. */
export const PROTECTION_VERB = String.raw`(?:leave|leaving|keep|keeping|preserve|preserving|retain|retaining)`;
/**
 * The words that end a protection clause where an instruction opens (a bare `and` before one closes the slot). The
 * list is kept narrow on purpose: a word such as `return`, `loop` or `record` can be a noun member of a protection
 * list ("keep the drums and return bus unchanged"), and a word that cuts the clause drops the members before it. The
 * backstop that reads held words widens this list for its own, separate question and never ends a clause with it.
 */
export const INSTRUCTION_VERB_WORDS: readonly string[] = [
    'turn',
    'set',
    'make',
    'raise',
    'lower',
    'boost',
    'cut',
    'reduce',
    'increase',
    'decrease',
    'add',
    'create',
    'remove',
    'delete',
    'rename',
    'insert',
    'copy',
    'duplicate',
    'trim',
    'split',
    'quantize',
    'transpose',
    'normalize',
    'bring',
    'apply',
    'load',
    'import',
    'export',
    'bounce',
    'render',
];
const INSTRUCTION_VERBS = String.raw`(?:${INSTRUCTION_VERB_WORDS.join('|')})`;

/**
 * A negation directly before a verb, with at most one adverb between ("do not ever", "don't even"): `not`, `never`,
 * `no`, `without`, `cannot` and the `n't` family, its apostrophe straight, curly or left out ("dont", "shouldnt").
 */
const NEGATION_BEFORE_VERB = String.raw`\b(?:not|never|no|without|cannot|\p{L}+n['’]t|(?:do|does|did|wo|ca|should|would|could|must|need|is|are|was|were|has|have|had)nt)\s+(?:(?:ever|even|just)\s+)?`;

const startPatterns: ReadonlyArray<{ kind: StartKind; pattern: RegExp }> = [
    { kind: 'verb', pattern: new RegExp(String.raw`\b${PROTECTION_VERB}\b`, 'giu') },
    {
        kind: 'prohibition',
        pattern: new RegExp(
            String.raw`\b(?:do\s+not|don['’]t|never)\s+(?:change|touch|alter|adjust|modify|edit|affect|move|mess\s+with|${STATE_TOGGLE_VERBS.join('|')})\b`,
            'giu'
        ),
    },
    { kind: 'prohibition', pattern: /\b(?:keep\s+(?:your\s+)?)?hands\s+off\b/giu },
    { kind: 'prohibition', pattern: /\bwithout\s+(?:touching|changing|altering|moving|editing)\b/giu },
    { kind: 'prohibition', pattern: /\bno\s+changes?\s+to\b/giu },
    // A skip verb a negation governs ("don't skip Keys", "without skipping Keys") includes what it names.
    {
        kind: 'prohibition',
        pattern: new RegExp(String.raw`(?<!${NEGATION_BEFORE_VERB})\b(?:${SKIP_VERBS.join('|')})\b`, 'giu'),
    },
    {
        kind: 'carve-out',
        pattern: /\b(?:except(?:\s+for)?|excluding|but\s+not|apart\s+from|other\s+than|besides)\b/giu,
    },
    // A "not" opening a coordinated part, after a comma, "and" or "or", sets its member apart as "but not"
    // does ("..., not the vocals", "and not Keys"). "not including" is the track-control restriction's own
    // phrase, which the grounding routes read there.
    { kind: 'carve-out', pattern: /(?<=(?:,|\b(?:and|or))\s*)\bnot\b(?!\s+including\b)/giu },
];
const instructionPattern = new RegExp(String.raw`\b${INSTRUCTION_VERBS}\b`, 'giu');
const instructionStartPattern = new RegExp(String.raw`^\s+${INSTRUCTION_VERBS}\b`, 'iu');
const joiningAndPattern = /\band\s+$/iu;
const conjunctionPattern = /\b(?:then|but|so|because)\b/giu;
const hardBoundaryPattern = /[;:\n]|[.!?](?=\s|$)/gu;

/** The words after the verb that close a protection, the refinement grammar's own plus the ones it shares. */
export const CLOSER_WORDS = String.raw`alone|intact|be|as\s+they\s+are|${refinementProtectionForms.closingPhrase}|${refinementProtectionForms.heldStatePhrase}|should\s+not\s+change`;
const closerPattern = new RegExp(String.raw`\b(?:${CLOSER_WORDS})\b`, 'giu');
/** A closer, a list joiner, and the start of an object, each read at the start of the text after an instruction verb. */
const closerAtStartPattern = new RegExp(String.raw`^(?:${CLOSER_WORDS})\b`, 'iu');
const listJoinerAtStartPattern = /^(?:and|or|plus)\b/iu;
const objectStartPattern = new RegExp(String.raw`^[\p{L}\p{N}${PROJECT_REFERENCE_MASK_GLYPH}]`, 'u');
/** What separates the members of a protection list. */
export const MEMBER_SEPARATOR =
    /\s*,\s*|\s+(?:and|or|nor|as\s+well\s+as|along\s+with|together\s+with|plus)\s+|\s*&\s*/giu;
/**
 * A state or control verb may give an instruction of its own where an instruction may start ("don't mute Keys, pan
 * and solo Drums"). One an owner preposition or a closing word follows is a control the list names; a list joiner
 * still leaves the verb in the list before an owner ("do not change pan, solo, and fader of Vocals").
 */
const stateInstructionPattern = new RegExp(
    String.raw`\b(?:${Array.from(new Set([...CONTROL_WORDS, ...STATE_TOGGLE_VERBS]))
        .map((verb) => `${verb}s?`)
        .join('|')})\b(?!\s*(?:$|[,;:.!?&]|(?:of|on|${CLOSER_WORDS})\b))`,
    'giu'
);
const headlessCloserPattern = new RegExp(
    String.raw`\b(?:as\s+they\s+are|${refinementProtectionForms.closingPhrase}|${refinementProtectionForms.heldStatePhrase}|should\s+not\s+change|intact)\b`,
    'giu'
);
/** Marks a search over a piece with no protection verb, where `intact` closes only after a state verb. */
const HEADLESS = 'headless';
export const FILLER_WORDS = String.raw`please|thanks|thank\s+you|too|now|for\s+now`;
const TRAILING_FILLER = new RegExp(String.raw`^[\s,]*(?:(?:${FILLER_WORDS})[\s,]*)*$`, 'iu');
/**
 * The marks that only close what a held state ends ("(keep Vocals locked)", "keep Vocals locked..."); a mark that
 * may negate or qualify is none of them.
 */
const CLOSING_MARKS = String.raw`[)\]}"'\u201D\u2019\u00BB.\u2026]`;
const HELD_STATE_TAIL = new RegExp(String.raw`^[\s,]*(?:(?:${FILLER_WORDS}|${CLOSING_MARKS})[\s,]*)*$`, 'iu');
const STATE_VERBS = /\s+(?:stays?|remains?|should\s+(?:stay|remain)|must\s+(?:stay|remain)|is|are)\s*$/iu;
const HELD_STATE_WORD = new RegExp(String.raw`^${refinementProtectionForms.heldStatePhrase}$`, 'u');
/** A stay verb directly before a word: `is` and `are` describe a state and never state a protection. */
export const STAY_VERB = String.raw`(?:stays?|remains?|(?:should|must)\s+(?:stay|remain))`;
const STAY_VERB_BEFORE = new RegExp(String.raw`\s+${STAY_VERB}\s*$`, 'iu');
/** A piece that opens on a protection verb is a title-cased request the verb readers skipped, not a subject. */
const OPENS_WITH_PROTECTION_VERB = new RegExp(String.raw`^\s*${PROTECTION_VERB}\b`, 'iu');
const LAST_WITH = /\bwith\s+(?![\s\S]*\bwith\s)/iu;

type StartKind = 'verb' | 'prohibition' | 'carve-out';
type Event = {
    index: number;
    end: number;
    kind: StartKind | 'cut' | 'instruction' | 'state-instruction';
    /** Where the text before the event ends: a bare `and` that joins it to the clause before belongs to the cut. */
    cutAt: number;
};
type Piece = {
    start: number;
    end: number;
    lead: { kind: StartKind; end: number; text: string } | null;
    memberSeparators: Range[];
    /** The stretch before this piece that the `then` cut opening it ended, when one did. */
    skipped: Range | null;
};
export type Slot = {
    /** What opened the clause: a protection verb, a prohibition ("without touching"), a carve-out, or nothing. */
    lead: StartKind | null;
    start: number;
    end: number;
    /** The whole clause, only when no unread text follows its closer. */
    completeRange: Range | null;
    /** The whole clause from its opening words, closed or not. */
    clause: Range;
    /** Original then separators continuing an explicitly opened, still-unclosed protection. */
    memberSeparators: Range[];
    /** Whether a closing word shows the clause is a closed protection, which a selection phrase needs. */
    strict: boolean;
    /** The word that closed the slot. */
    closer: string | null;
    /** Where that closing word stands, so a held-state word the reader consumed can be told from one it did not. */
    closerRange: Range | null;
    /** Whether the slot only exempts what it names from a protection beside it ("leave Bass alone except Keys"). */
    exempts: boolean;
    /** Whether `otherwise` closes or follows the protection: it keeps everything but the request's own targets. */
    otherwise: boolean;
    /** The state verb a negation governs ("don't mute"): the slot keeps only that state of what it names. */
    stateVerb: string | null;
    /** For a slot with no opening words, the stretch its subject reading skipped (after `then`, `with`, `together with`). */
    skipped: Range | null;
};
export type Range = { start: number; end: number };

/**
 * A capitalized word inside a sentence belongs to a title-cased name ("Keep Them Separate"), not to a request,
 * unless a conjunction or a comma or dash opens its clause ("but Keep the Drum Bus unchanged", "Alright, Keep Alpha alone").
 */
function opensTitleCasedPhrase(masked: string, index: number, names: readonly Range[]): boolean {
    return (
        /^\p{Lu}/u.test(masked.slice(index)) &&
        !opensClause(masked, index) &&
        !followsConjunction(masked, index) &&
        !followsPunctuationBoundary(masked, index, names)
    );
}

/** Whether a comma or a dash ends the text right before the index, outside every project object name in `names`. */
function followsPunctuationBoundary(masked: string, index: number, names: readonly Range[]): boolean {
    const before = masked.slice(0, index).trimEnd();
    const punctuation = before.length - 1;
    const insideName = names.some((name) => punctuation >= name.start && punctuation < name.end);
    return /[,\-–—]$/u.test(before) && !insideName;
}

function followsConjunction(masked: string, index: number): boolean {
    return /\b(?:and|but|then|so)$/iu.test(masked.slice(0, index).trimEnd());
}

/** Whether a clause starts at the index: a sentence start, or after a semicolon or colon. */
function opensClause(masked: string, index: number): boolean {
    return isSentenceInitial(masked, index) || /[;:]$/u.test(masked.slice(0, index).trimEnd());
}

function isSentenceInitial(masked: string, index: number): boolean {
    const before = masked.slice(0, index).trimEnd();
    return before.length === 0 || /[.!?\n]$/u.test(before);
}

/**
 * A position where a new instruction can start, never inside its owner's name. An instruction verb cuts a protection
 * clause wherever it opens one here.
 */
function opensInstruction(masked: string, index: number): boolean {
    return (
        opensClause(masked, index) ||
        followsConjunction(masked, index) ||
        masked.slice(0, index).trimEnd().endsWith(',')
    );
}

/**
 * Whether the word an instruction verb opens is followed by an object. A listed word that a closer ("alone"), a list
 * joiner ("and") or punctuation follows is a noun member of the protection list ("keep the drums and loop alone"), not
 * a verb, so it ends nothing. Only a word or a masked project name right after the verb is an object; the end of the
 * text is none.
 */
function takesObject(masked: string, verbEnd: number): boolean {
    const rest = masked.slice(verbEnd).trimStart();
    return objectStartPattern.test(rest) && !closerAtStartPattern.test(rest) && !listJoinerAtStartPattern.test(rest);
}

/**
 * Whether a verb at `start`..`end` opens an instruction that goes on to take an object. The backstop that reads held
 * words asks it of its own wider verb list; it never decides where a protection clause ends.
 */
function opensInstructionWithObject(masked: string, start: number, end: number): boolean {
    return opensInstruction(masked, start) && takesObject(masked, end);
}

/** The index of the `and` that joins an instruction starting at `index` to the clause before it, else `index`. */
function joiningAndStart(masked: string, index: number): number {
    const joining = joiningAndPattern.exec(masked.slice(0, index));
    return joining === null ? index : joining.index;
}

/** A start inside a longer one is part of it: the `keep` of "keep your hands off" opens no clause of its own. */
function isInsideLongerStart(start: Event, starts: readonly Event[]): boolean {
    return starts.some(
        (other) =>
            other !== start &&
            other.index <= start.index &&
            other.end >= start.end &&
            other.end - other.index > start.end - start.index
    );
}

function collectStarts(masked: string, names: readonly Range[]): Event[] {
    const starts = startPatterns.flatMap(({ kind, pattern }) =>
        Array.from(masked.matchAll(pattern), (match) => ({
            index: match.index,
            end: match.index + match[0].length,
            kind,
            cutAt: match.index,
        })).filter((start) => !opensTitleCasedPhrase(masked, start.index, names))
    );
    return starts.filter((start) => !isInsideLongerStart(start, starts));
}

/** The spans of the words that open a protection, so a caller blanking object names can leave them readable. */
function readProtectionStartRanges(masked: string, names: readonly Range[] = []): Range[] {
    return collectStarts(masked, names).map(({ index, end }) => ({ start: index, end }));
}

/** A `then` opening an instruction cuts where its joining `and` starts, so the conjunction stays with the instruction. */
function readBoundaryCutAt(masked: string, match: RegExpExecArray): number {
    const opensInstructionAfterThen =
        match[0].toLowerCase() === 'then' && instructionStartPattern.test(masked.slice(match.index + match[0].length));
    if (!opensInstructionAfterThen) {
        return match.index;
    }
    return joiningAndStart(masked, match.index);
}

function collectEvents(masked: string, names: readonly Range[]): Event[] {
    const starts = collectStarts(masked, names);
    const insideStart = (index: number) => starts.some((start) => index >= start.index && index < start.end);
    const cuts: Event[] = [hardBoundaryPattern, conjunctionPattern].flatMap((pattern) =>
        Array.from(masked.matchAll(pattern), (match) => ({
            index: match.index,
            end: match.index + match[0].length,
            kind: 'cut' as const,
            cutAt: readBoundaryCutAt(masked, match),
        })).filter((cut) => !insideStart(cut.index))
    );
    const readInstructions = (pattern: RegExp, kind: 'instruction' | 'state-instruction'): Event[] =>
        Array.from(masked.matchAll(pattern), (match) => ({
            index: match.index,
            end: match.index + match[0].length,
            kind,
            cutAt: joiningAndStart(masked, match.index),
        })).filter((cut) => !insideStart(cut.index) && opensInstruction(masked, cut.index));
    const instructions = [
        ...readInstructions(instructionPattern, 'instruction'),
        ...readInstructions(stateInstructionPattern, 'state-instruction'),
    ];
    return [...starts, ...cuts, ...instructions].toSorted(
        (left, right) => left.index - right.index || right.end - left.end
    );
}

/** A closed object-form member remains an owner even when its first word can also begin an instruction. */
function continuesProtectionOwner(masked: string, event: Event, lead: Piece['lead']): boolean {
    if (lead === null || lead.kind === 'carve-out') {
        return false;
    }
    if (findCloser(masked, lead.end, event.index, closerPattern, lead.text) !== null) {
        return false;
    }
    const boundary = masked.slice(event.end).search(hardBoundaryPattern);
    const end = boundary === -1 ? masked.length : event.end + boundary;
    const closer = findCloser(masked, event.end, end, closerPattern, lead.text);
    if (closer === null) {
        return false;
    }
    const tokens = protectionObjectForms.readTokens(masked, masked, { start: event.index, end: closer.start });
    return protectionObjectForms.readObjectForm(tokens, false, []) !== null;
}

/**
 * A coordinated "not" carves its member out only of a change instruction ("turn Drums down 3 dB, not Keys"). After a
 * protection it belongs to that protection's own member list ("keep Keys, not Bass, unchanged", "do not change Keys,
 * not Bass or Drums"), which the protection reads whole, so it opens no carve-out there.
 */
function insideOpenProtection(masked: string, event: Event, lead: Piece['lead']): boolean {
    if (event.kind !== 'carve-out' || masked.slice(event.index, event.end).toLowerCase() !== 'not') {
        return false;
    }
    return lead?.kind === 'verb' || lead?.kind === 'prohibition';
}

/**
 * Whether the protection names its owner between its opening words and the index: a project object, a track position
 * ("track 2", "the second track") or the selection ("this track", "it").
 */
function namesOwnerBefore(
    masked: string,
    lead: NonNullable<Piece['lead']>,
    index: number,
    names: readonly Range[]
): boolean {
    const stated = masked.slice(lead.end, index);
    if (
        stated.includes(PROJECT_REFERENCE_MASK_GLYPH) ||
        trackPositions.states(stated) ||
        statesSelectionPhrase(stated) ||
        names.some((name) => name.start >= lead.end && name.end <= index)
    ) {
        return true;
    }
    return statedMembers(masked, lead.end, index).some((range) => statesMemberOwner(masked, range));
}

/** The members of the text between a protection's opening words and the index, split where a list separates. */
function statedMembers(masked: string, start: number, end: number): Range[] {
    const ranges: Range[] = [];
    let cursor = start;
    for (const separator of masked.slice(start, end).matchAll(MEMBER_SEPARATOR)) {
        const separatorStart = start + separator.index;
        ranges.push({ start: cursor, end: separatorStart });
        cursor = separatorStart + separator[0].length;
    }
    ranges.push({ start: cursor, end });
    return ranges;
}

/** Whether one member names a protection owner by an object, role-family or rest-of-mix form. */
function statesMemberOwner(masked: string, range: Range): boolean {
    const text = masked.slice(range.start, range.end).trim();
    if (text.length === 0) {
        return false;
    }
    if (REST_OF_MIX.test(text)) {
        return true;
    }
    const raw = protectionObjectForms.readTokens(masked, masked, range);
    const isPossessiveS = (token: { lower: string }, index: number) => token.lower === 's' && index > 0;
    const tokens = raw.filter((token, index) => !isPossessiveS(token, index));
    if (tokens.length === 0) {
        return false;
    }
    const possessive = raw.some(isPossessiveS);
    return (
        readRoleFamilyProtection(tokens, () => ['owner']) !== null ||
        protectionObjectForms.readObjectForm(tokens, possessive, []) !== null
    );
}

/**
 * A state verb ends a prohibition as an instruction of its own only once the prohibition has named its owner, and only
 * where an instruction may start, after a comma, `and`, `but` or `then` ("don't mute Keys, mute Drums"). Before any
 * owner it is one more state the prohibition lists ("don't mute and solo Keys"), and after `or` or `nor` the negation
 * carries on ("don't mute Keys or solo Drums"). A protection verb's closing word decides what it keeps ("leave Bass
 * then mute Keys alone"), so a state verb never ends one.
 */
function continuesStateProhibition(
    masked: string,
    event: Event,
    lead: Piece['lead'],
    names: readonly Range[]
): boolean {
    if (lead?.kind !== 'prohibition' || !namesOwnerBefore(masked, lead, event.index, names)) {
        return true;
    }
    const word = masked.slice(event.index, event.end).toLowerCase();
    const stateToggle = STATE_TOGGLE_VERBS.some((verb) => word === verb || word === `${verb}s`);
    const stateVerb = readStateVerb(lead.text);
    if (stateVerb === null && (!stateToggle || hasOwnerlessControlMember(masked, lead.end, event.index))) {
        return true;
    }
    return continuesProtectionOwner(masked, event, lead);
}

/** Whether the text before an instruction ends on a control member still in the list, so a state verb must not cut it off. */
function hasOwnerlessControlMember(masked: string, start: number, end: number): boolean {
    const text = masked
        .slice(start, end)
        .trimEnd()
        .replace(/(?:^|\s)(?:and|or|nor|plus)\s*$/iu, '')
        .trimEnd();
    const last = text.split(MEMBER_SEPARATOR).findLast((member) => member.trim() !== '');
    if (last === undefined) {
        return false;
    }
    const words = (last.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
        (word) => !CONNECTIVE_WORDS.has(word) && word !== 'its' && word !== 'their'
    );
    if (words.length === 0) {
        return false;
    }
    if (words.every((word) => protectionObjectForms.isControl(word))) {
        return true;
    }
    return /\b(?:of|on)\b/iu.test(last) && words.some((word) => protectionObjectForms.isControl(word));
}

/** Whether an instruction verb or a coordinated "not" belongs to the protection still open before it. */
function continuesOpenProtection(masked: string, event: Event, lead: Piece['lead'], names: readonly Range[]): boolean {
    if (event.kind === 'instruction') {
        return continuesProtectionOwner(masked, event, lead);
    }
    if (event.kind === 'state-instruction') {
        return continuesStateProhibition(masked, event, lead, names);
    }
    return insideOpenProtection(masked, event, lead);
}

/** The text cut at boundaries, instruction verbs and conjunctions, and before every protection start. */
function splitPieces(masked: string, names: readonly Range[]): Piece[] {
    const pieces: Piece[] = [];
    let cursor = 0;
    let lead: Piece['lead'] = null;
    let memberSeparators: Range[] = [];
    let skipped: Range | null = null;
    for (const event of collectEvents(masked, names)) {
        if (event.index < cursor) {
            continue;
        }
        if (continuesOpenProtection(masked, event, lead, names)) {
            continue;
        }
        if (
            event.kind === 'cut' &&
            masked.slice(event.index, event.end).toLowerCase() === 'then' &&
            lead?.kind === 'verb' &&
            findCloser(masked, lead.end, event.index, closerPattern, lead.text) === null
        ) {
            memberSeparators.push({ start: event.index, end: event.end });
            continue;
        }
        pieces.push({ start: cursor, end: Math.max(cursor, event.cutAt), lead, memberSeparators, skipped });
        skipped = protectionSlotContext.afterThenCut(masked, pieces, event);
        memberSeparators = [];
        if (event.kind === 'cut' || event.kind === 'instruction' || event.kind === 'state-instruction') {
            cursor = event.end;
            lead = null;
        } else {
            cursor = event.index;
            lead = { kind: event.kind, end: event.end, text: masked.slice(event.index, event.end) };
        }
    }
    pieces.push({ start: cursor, end: masked.length, lead, memberSeparators, skipped });
    return pieces;
}

type Closer = Range & { word: string };

function readCompleteRange(masked: string, piece: Piece, closer: Closer | null, requiresCloser: boolean): Range | null {
    if (closer === null) {
        if (requiresCloser) {
            return null;
        }
    } else if (
        !(isHeldStateWord(closer.word) ? HELD_STATE_TAIL : TRAILING_FILLER).test(masked.slice(closer.end, piece.end))
    ) {
        return null;
    }
    return { start: piece.start, end: piece.end };
}

function isHeldStateWord(word: string): boolean {
    return HELD_STATE_WORD.test(word);
}

/**
 * Whether a held-state word closes the clause: it must end the clause, after a protection verb or, with no verb,
 * after a stay verb.
 */
function closesAsHeldState(
    masked: string,
    found: { from: number; matchIndex: number; closerEnd: number; end: number },
    verb: string | null
): boolean {
    const tail = masked.slice(found.closerEnd, found.end);
    if (!HELD_STATE_TAIL.test(tail) && !tailStatesAction(tail)) {
        return false;
    }
    if (verb === HEADLESS) {
        return STAY_VERB_BEFORE.test(masked.slice(found.from, found.from + found.matchIndex));
    }
    return verb !== null;
}

/** The first closing word of a text whose closure is sound: "the same" closes only the clause it ends. */
function findCloser(masked: string, from: number, end: number, pattern: RegExp, verb: string | null): Closer | null {
    for (const match of masked.slice(from, end).matchAll(pattern)) {
        const word = match[0].toLowerCase();
        const closerEnd = from + match.index + match[0].length;
        if (word === 'be' && !/^leav/iu.test(verb ?? '')) {
            continue;
        }
        if (/^the\s+same$/u.test(word) && !TRAILING_FILLER.test(masked.slice(closerEnd, end))) {
            continue;
        }
        if (
            isHeldStateWord(word) &&
            !closesAsHeldState(masked, { from, matchIndex: match.index, closerEnd, end }, verb)
        ) {
            continue;
        }
        if (verb === HEADLESS && word === 'intact' && !STATE_VERBS.test(masked.slice(from, from + match.index))) {
            continue;
        }
        return { start: from + match.index, end: closerEnd, word };
    }
    return null;
}

/** The joiners and filler a member may open with after a comma ("..., and then please mute Keys"). */
const LEADING_CONNECTIVE = new RegExp(String.raw`^(?:(?:and|or|then|${FILLER_WORDS})\b[\s,]*)+`, 'iu');

/**
 * A member that opens with an instruction verb or a control word used as a verb states a change, not a protection,
 * read past any leading joiner or filler. A control word is a verb only when the member goes on past it and not
 * into `of` or `on`: "fader of Bass" and a bare "pan" name controls, "mute the bass" and "pan Keys left" act.
 */
function statesAction(member: string): boolean {
    const text = member.trimStart().replace(LEADING_CONNECTIVE, '');
    if (instructionStartPattern.test(` ${text}`)) {
        return true;
    }
    const [first = '', next = ''] = text.toLowerCase().split(/\s+/u);
    return protectionObjectForms.isControl(first) && next !== '' && next !== 'of' && next !== 'on';
}

/** A member that is only filler or a spoken aside ("please", "ok") names nothing, so it is read past. */
const ASIDE_ONLY = new RegExp(String.raw`^[\s,]*(?:(?:ok|okay|actually|also|just|${FILLER_WORDS})[\s,]*)*$`, 'iu');

/**
 * Whether the first member after a held state, past filler and a member separator, states an action. A plain name
 * between the held state and a later action belongs to the list, so the held state does not close before it.
 */
function tailStatesAction(tail: string): boolean {
    const [lead = '', ...members] = tail.split(MEMBER_SEPARATOR);
    if (!TRAILING_FILLER.test(lead)) {
        return false;
    }
    const first = members.find((member) => !ASIDE_ONLY.test(member));
    return first !== undefined && statesAction(first);
}

/**
 * Whether the text between two closers continues the list: after at most filler it holds a member separator,
 * and no member it holds states an action.
 */
function continuesList(between: string): boolean {
    const [lead = '', ...members] = between.split(MEMBER_SEPARATOR);
    return members.length > 0 && TRAILING_FILLER.test(lead) && !members.some(statesAction);
}

/**
 * The closer that ends a verb-led slot. A closed member followed by a separator and another member that closes
 * under its own rules continues the list, so the slot ends at the last such closer.
 */
function findLastListCloser(masked: string, from: number, end: number, verb: string): Closer | null {
    let last = findCloser(masked, from, end, closerPattern, verb);
    while (last !== null) {
        const next = findCloser(masked, last.end, end, closerPattern, verb);
        if (next === null || !continuesList(masked.slice(last.end, next.start))) {
            return last;
        }
        last = next;
    }
    return null;
}

function readCloserRange(closer: Closer | null): Range | null {
    return closer === null ? null : { start: closer.start, end: closer.end };
}

/** The reference a piece protects, and whether a closing word shows it is read as a closed protection. */
function readSlot(
    masked: string,
    piece: Piece
): (Omit<Slot, 'lead' | 'clause' | 'skipped'> & { skipped?: Range | null }) | null {
    const { lead } = piece;
    if (lead === null) {
        const closer = findCloser(masked, piece.start, piece.end, headlessCloserPattern, HEADLESS);
        if (closer === null || OPENS_WITH_PROTECTION_VERB.test(masked.slice(piece.start, piece.end))) {
            return null;
        }
        const before = masked.slice(piece.start, closer.start);
        const withEnd = LAST_WITH.exec(before);
        const start = piece.start + (withEnd === null ? 0 : withEnd.index + withEnd[0].length);
        const end = closer.start - (STATE_VERBS.exec(before)?.[0].length ?? 0);
        return {
            start,
            end: Math.max(start, end),
            completeRange: readCompleteRange(masked, piece, closer, true),
            memberSeparators: piece.memberSeparators,
            strict: true,
            closer: closer.word,
            closerRange: { start: closer.start, end: closer.end },
            exempts: false,
            otherwise: false,
            stateVerb: null,
            skipped: protectionSlotContext.skippedThrough(piece, start),
        };
    }
    if (lead.kind === 'carve-out') {
        return {
            start: lead.end,
            end: piece.end,
            completeRange: { start: piece.start, end: piece.end },
            memberSeparators: piece.memberSeparators,
            strict: true,
            closer: null,
            closerRange: null,
            exempts: false,
            otherwise: false,
            stateVerb: null,
        };
    }
    if (lead.kind === 'prohibition') {
        const closer = findCloser(masked, lead.end, piece.end, closerPattern, null);
        return {
            start: lead.end,
            end: closer?.start ?? piece.end,
            completeRange: readCompleteRange(masked, piece, closer, false),
            memberSeparators: piece.memberSeparators,
            strict: true,
            closer: closer?.word ?? null,
            closerRange: readCloserRange(closer),
            exempts: false,
            otherwise: false,
            stateVerb: readStateVerb(lead.text),
        };
    }
    const closer = findLastListCloser(masked, lead.end, piece.end, lead.text);
    return {
        start: lead.end,
        end: closer?.start ?? piece.end,
        completeRange: readCompleteRange(masked, piece, closer, true),
        memberSeparators: piece.memberSeparators,
        strict: closer !== null,
        closer: closer?.word ?? null,
        closerRange: readCloserRange(closer),
        exempts: false,
        otherwise: false,
        stateVerb: null,
    };
}

/** The state verb that ends a prohibition's opening words ("don't mute"), or null for any other prohibition. */
function readStateVerb(opening: string): string | null {
    const verb = opening.toLowerCase().split(/\s+/u).at(-1) ?? '';
    return STATE_TOGGLE_VERBS.includes(verb) ? verb : null;
}

/** Every slot of the text, a carve-out right after a protection marked as only exempting from it. */
function readSlots(masked: string, names: readonly Range[] = []): Slot[] {
    const slots: Slot[] = [];
    const pieces = splitPieces(masked, names);
    let previousProtects = false;
    for (const [index, piece] of pieces.entries()) {
        const slot = readSlot(masked, piece);
        if (slot === null) {
            previousProtects = false;
            continue;
        }
        const isCarveOut = piece.lead?.kind === 'carve-out';
        const otherwise = protectionSlotContext.readsOtherwise(masked, pieces, index);
        slots.push({
            ...slot,
            skipped: slot.skipped ?? null,
            lead: piece.lead?.kind ?? null,
            clause: { start: piece.start, end: piece.end },
            exempts: isCarveOut && previousProtects,
            otherwise,
        });
        previousProtects = piece.lead?.kind === 'verb' || piece.lead?.kind === 'prohibition';
    }
    return slots;
}

export const protectionSlots = {
    read: readSlots,
    startRanges: readProtectionStartRanges,
    opensInstructionWithObject,
    statesAction,
    startsInstruction: (text: string) => instructionStartPattern.test(` ${text.trimStart()}`),
} as const;
