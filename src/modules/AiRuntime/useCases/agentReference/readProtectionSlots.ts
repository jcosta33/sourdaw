import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { combineProtectionReadings } from './combineProtectionReadings';
import { isExplicitCommandClause } from './groundingStrategies/isExplicitCommandClause';
import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { KIND_NOUNS, OWNER_PREPOSITIONS, protectionObjectForms, SKIP_VERBS } from './protectionObjectForms';
import { protectionSlotContext } from './readProtectionSlotContext';
import { CLAUSE_OPENING_PROTECT, selfClosingProtection } from './readSelfClosingProtection';
import { refinementProtectionForms } from './refinementProtectionForms';

/** Where an explicit protection clause sits in a request: the references it protects and how it was closed. */

const BASE_PROTECTION_VERB_WORDS = 'leave|leaving|keep|keeping|preserve|preserving|retain|retaining';
/**
 * The protection verbs both readers take, none of which protects without a closing word here. The clip reader takes
 * these alone: it refuses a request with an unfinished protection, so a verb added here refuses requests. The track
 * reader also reads them by themselves, so what they protect stands whatever its other verbs read beside it.
 */
export const BASE_PROTECTION_VERB = String.raw`(?:${BASE_PROTECTION_VERB_WORDS})`;
/**
 * The track reader's protection verbs. `hold` is left out because it also names a gate, delay or arpeggiator setting,
 * and `maintain` because "maintain safe headroom" or "maintain the groove" states a quality. `protect` is one only
 * where it opens a clause, so a pattern built from this needs the `u` flag and reads the text before the verb.
 */
export const PROTECTION_VERB = String.raw`(?:${BASE_PROTECTION_VERB_WORDS}|${CLAUSE_OPENING_PROTECT})`;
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

/** The openers that are no protection verb, read alike whichever verbs a reader takes. */
const nonVerbStartPatterns: ReadonlyArray<StartPattern> = [
    {
        kind: 'prohibition',
        pattern:
            /\b(?:do\s+not|don['’]t|never)\s+(?:change|touch|alter|adjust|modify|edit|affect|move|mess\s+with)\b/giu,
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

/** The protection verbs one reader cuts and reads slots by. */
type VerbSet = {
    reader: ProtectionReader;
    startPatterns: ReadonlyArray<StartPattern>;
    /** A piece that opens on a protection verb is a title-cased request the verb readers skipped, not a subject. */
    opensWithVerb: RegExp;
    /** Whether a verb may protect its object with no closing word. */
    selfCloses: boolean;
};

function buildVerbSet(reader: ProtectionReader, verb: string, selfCloses: boolean): VerbSet {
    return {
        reader,
        startPatterns: [{ kind: 'verb', pattern: new RegExp(String.raw`\b${verb}\b`, 'giu') }, ...nonVerbStartPatterns],
        opensWithVerb: new RegExp(String.raw`^\s*${verb}\b`, 'iu'),
        selfCloses,
    };
}

const TRACK_VERBS = buildVerbSet('track', PROTECTION_VERB, true);
const BASE_VERBS = buildVerbSet('base', BASE_PROTECTION_VERB, false);
const VERB_SETS = { track: TRACK_VERBS, base: BASE_VERBS } as const;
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
export const MEMBER_SEPARATOR = /\s*,\s*|\s+(?:and|or|as\s+well\s+as|along\s+with|together\s+with|plus)\s+|\s*&\s*/giu;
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
const LAST_WITH = /\bwith\s+(?![\s\S]*\bwith\s)/iu;

type StartKind = 'verb' | 'prohibition' | 'carve-out';
type StartPattern = { kind: StartKind; pattern: RegExp };
type Event = {
    index: number;
    end: number;
    kind: StartKind | 'cut' | 'instruction';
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
/** A verb set the slots are read by: the track reader's, or the base verbs alone. */
export type ProtectionReader = 'track' | 'base';
export type Slot = {
    /** The verb set that read the slot. */
    readBy: ProtectionReader;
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

function collectStarts(masked: string, names: readonly Range[], verbs: VerbSet): Event[] {
    const starts = verbs.startPatterns.flatMap(({ kind, pattern }) =>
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
function readProtectionStartRanges(masked: string, names: readonly Range[], verbs: VerbSet): Range[] {
    return collectStarts(masked, names, verbs).map(({ index, end }) => ({ start: index, end }));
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

function collectEvents(masked: string, names: readonly Range[], verbs: VerbSet): Event[] {
    const starts = collectStarts(masked, names, verbs);
    const insideStart = (index: number) => starts.some((start) => index >= start.index && index < start.end);
    const cuts: Event[] = [hardBoundaryPattern, conjunctionPattern].flatMap((pattern) =>
        Array.from(masked.matchAll(pattern), (match) => ({
            index: match.index,
            end: match.index + match[0].length,
            kind: 'cut' as const,
            cutAt: readBoundaryCutAt(masked, match),
        })).filter((cut) => !insideStart(cut.index))
    );
    const instructions: Event[] = Array.from(masked.matchAll(instructionPattern), (match) => ({
        index: match.index,
        end: match.index + match[0].length,
        kind: 'instruction' as const,
        cutAt: joiningAndStart(masked, match.index),
    })).filter((cut) => !insideStart(cut.index) && opensInstruction(masked, cut.index));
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

/** Whether an instruction verb or a coordinated "not" belongs to the protection still open before it. */
function continuesOpenProtection(masked: string, event: Event, lead: Piece['lead']): boolean {
    if (event.kind === 'instruction') {
        return continuesProtectionOwner(masked, event, lead);
    }
    return insideOpenProtection(masked, event, lead);
}

/** The text cut at boundaries, instruction verbs and conjunctions, and before every protection start. */
function splitPieces(masked: string, names: readonly Range[], verbs: VerbSet): Piece[] {
    const pieces: Piece[] = [];
    let cursor = 0;
    let lead: Piece['lead'] = null;
    let memberSeparators: Range[] = [];
    let skipped: Range | null = null;
    for (const event of collectEvents(masked, names, verbs)) {
        if (event.index < cursor) {
            continue;
        }
        if (continuesOpenProtection(masked, event, lead)) {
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
        if (event.kind === 'cut' || event.kind === 'instruction') {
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
    return protectionObjectForms.isControl(first) && next !== '' && !OWNER_PREPOSITIONS.has(next);
}

/** The spoken asides and filler words, which name nothing. */
const ASIDE_WORDS = String.raw`ok|okay|actually|also|just|${FILLER_WORDS}`;

/** A member that is only filler or a spoken aside ("please", "ok") names nothing, so it is read past. */
const ASIDE_ONLY = new RegExp(String.raw`^[\s,]*(?:(?:${ASIDE_WORDS})[\s,]*)*$`, 'iu');

/** Where the object of a self-closing protection may give way to the next instruction. */
const OBJECT_SEPARATOR = new RegExp(String.raw`${MEMBER_SEPARATOR.source}|\bthen\b`, 'giu');
/** The joiners, asides and filler a new instruction may open with after a separator ("and then please ..."). */
const INSTRUCTION_LEAD_IN = new RegExp(String.raw`^(?:[\s,]*\b(?:and|or|then|${ASIDE_WORDS})\b)*[\s,]*`, 'iu');
const WORD_OR_MARK = new RegExp(String.raw`[\p{L}\p{N}${PROJECT_REFERENCE_MASK_GLYPH}]+|\S`, 'gu');
const LEADING_WORD = new RegExp(String.raw`^[\p{L}\p{N}${PROJECT_REFERENCE_MASK_GLYPH}]+`, 'u');
/** Words after a verb that continue a list or a protection rather than name what the verb acts on. */
const NO_OBJECT_AT_START = new RegExp(
    String.raw`^(?:${FILLER_WORDS}|as\s+well\s+as|along\s+with|together\s+with)\b`,
    'iu'
);

/** The mark a quotation opens with; the quoted content is masked to spaces, so the mark is all that shows the name. */
const OPENING_QUOTE = /^["'“‘]/u;

/**
 * Whether an object follows a verb. A quoted name is one. A kind noun that ends the member ("melody track") is part of
 * a name, while one that something follows ("mute track 2") opens the object.
 */
function namesObject(rest: string): boolean {
    const text = rest.trimStart();
    if (OPENING_QUOTE.test(text)) {
        return true;
    }
    const [word = ''] = LEADING_WORD.exec(text) ?? [];
    const lower = word.toLowerCase();
    if (!takesObject(text, 0) || NO_OBJECT_AT_START.test(text) || OWNER_PREPOSITIONS.has(lower)) {
        return false;
    }
    return !KIND_NOUNS.has(lower) || namesObject(text.slice(word.length));
}

/**
 * Whether the text after a separator opens an instruction of its own: a control word used as a verb, or a command the
 * action catalog knows, with an object after it. A masked project name is a member, whatever its words.
 */
function opensOwnInstruction(textAfterSeparator: string): boolean {
    const text = textAfterSeparator.replace(INSTRUCTION_LEAD_IN, '');
    if (text.startsWith(PROJECT_REFERENCE_MASK_GLYPH)) {
        return false;
    }
    const words = Array.from(text.matchAll(WORD_OR_MARK));
    const run = protectionObjectForms.readControlRun(words.map((word) => word[0].toLowerCase()));
    if (run.namesOwner) {
        return false;
    }
    if (run.length === 0 && !isExplicitCommandClause(text, getExecutableAppActionGroundingCatalog())) {
        return false;
    }
    const verbEnd = words[Math.max(run.length, 1) - 1];
    return verbEnd !== undefined && namesObject(text.slice(verbEnd.index + verbEnd[0].length));
}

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

type SlotReading = Omit<Slot, 'readBy' | 'lead' | 'clause' | 'skipped'> & { skipped?: Range | null };

/**
 * The slot a protection verb opens. With no closer, a verb that protects its object by itself where it opens a clause
 * ("protect the Vocals and lower Guitar") closes it up to a `while` clause; otherwise the slot stays open.
 */
function readVerbSlot(masked: string, piece: Piece, lead: NonNullable<Piece['lead']>, verbs: VerbSet): SlotReading {
    const closer = findLastListCloser(masked, lead.end, piece.end, lead.text);
    if (
        closer === null &&
        verbs.selfCloses &&
        selfClosingProtection.closesItself(masked, lead.end - lead.text.length)
    ) {
        const end = selfClosingProtection.findObjectEnd(masked, lead.end, piece.end, {
            separators: OBJECT_SEPARATOR,
            opensInstruction: opensOwnInstruction,
        });
        return {
            start: lead.end,
            end,
            completeRange: { start: piece.start, end },
            memberSeparators: piece.memberSeparators,
            strict: true,
            closer: null,
            closerRange: null,
            exempts: false,
            otherwise: false,
        };
    }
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
    };
}

/** The reference a piece protects, and whether a closing word shows it is read as a closed protection. */
function readSlot(masked: string, piece: Piece, verbs: VerbSet): SlotReading | null {
    const { lead } = piece;
    if (lead === null) {
        const closer = findCloser(masked, piece.start, piece.end, headlessCloserPattern, HEADLESS);
        if (closer === null || verbs.opensWithVerb.test(masked.slice(piece.start, piece.end))) {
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
        };
    }
    return readVerbSlot(masked, piece, lead, verbs);
}

/** Every slot of the text, a carve-out right after a protection marked as only exempting from it. */
function readSlots(masked: string, names: readonly Range[], verbs: VerbSet): Slot[] {
    const slots: Slot[] = [];
    const pieces = splitPieces(masked, names, verbs);
    let previousProtects = false;
    for (const [index, piece] of pieces.entries()) {
        const slot = readSlot(masked, piece, verbs);
        if (slot === null) {
            previousProtects = false;
            continue;
        }
        const isCarveOut = piece.lead?.kind === 'carve-out';
        const otherwise = protectionSlotContext.readsOtherwise(masked, pieces, index);
        slots.push({
            ...slot,
            readBy: verbs.reader,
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

/** The track reader's slots: what the base verbs read, plus what the track reader's verbs read beside it. */
function readTrackSlots(masked: string, names: readonly Range[]): Slot[] {
    return combineProtectionReadings(readSlots(masked, names, BASE_VERBS), readSlots(masked, names, TRACK_VERBS));
}

export const protectionSlots = {
    read: (masked: string, names: readonly Range[] = [], reader: ProtectionReader = 'track') =>
        reader === 'track' ? readTrackSlots(masked, names) : readSlots(masked, names, BASE_VERBS),
    startRanges: (masked: string, names: readonly Range[] = [], reader: ProtectionReader = 'track') =>
        readProtectionStartRanges(masked, names, VERB_SETS[reader]),
    opensInstructionWithObject,
    statesAction,
    startsInstruction: (text: string) => instructionStartPattern.test(` ${text.trimStart()}`),
} as const;
