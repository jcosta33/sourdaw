import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { protectionObjectForms, SKIP_VERBS, STATE_TOGGLE_VERBS } from './protectionObjectForms';
import { statesSelectionPhrase } from './protectionSelectionPhrases';
import { statesTrackPosition } from './readTrackPosition';
import { refinementProtectionForms } from './refinementProtectionForms';

/** Where an explicit protection clause sits in a request: the references it protects and how it was closed. */

/** The one definition of a protection verb, shared with the clip reader so the two cannot drift apart. */
export const PROTECTION_VERB = String.raw`(?:leave|leaving|keep|keeping|preserve|preserving|retain|retaining)`;
const INSTRUCTION_VERBS = String.raw`(?:turn|set|make|raise|lower|boost|cut|reduce|increase|decrease|add|create|remove|delete|rename|insert|copy|duplicate|trim|split|quantize|transpose|normalize|bring|apply|load|import|export|bounce|render)`;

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
/** The words after the verb that close a protection, the refinement grammar's own plus the ones it shares. */
const CLOSING_WORDS = String.raw`alone|intact|be|as\s+they\s+are|${refinementProtectionForms.closingPhrase}|should\s+not\s+change`;
/**
 * A state verb that names its own object may give an instruction of its own where an instruction may start ("don't
 * mute Keys, mute Drums"); one a list joiner, an owner or a closing word follows is a control the list names ("do not
 * change pan, solo, and fader of Vocals").
 */
const stateInstructionPattern = new RegExp(
    String.raw`\b(?:${STATE_TOGGLE_VERBS.join('|')})\b(?!\s*(?:$|[,;:.!?&]|(?:and|or|nor|plus|of|on|${CLOSING_WORDS})\b))`,
    'giu'
);
const instructionStartPattern = new RegExp(String.raw`^\s+${INSTRUCTION_VERBS}\b`, 'iu');
const joiningAndPattern = /\band\s+$/iu;
const conjunctionPattern = /\b(?:then|but|so|because)\b/giu;
const hardBoundaryPattern = /[;:\n]|[.!?](?=\s|$)/gu;

const closerPattern = new RegExp(String.raw`\b(?:${CLOSING_WORDS})\b`, 'giu');
const headlessCloserPattern = new RegExp(
    String.raw`\b(?:as\s+they\s+are|${refinementProtectionForms.closingPhrase}|should\s+not\s+change|intact)\b`,
    'giu'
);
/** Marks a search over a piece with no protection verb, where `intact` closes only after a state verb. */
const HEADLESS = 'headless';
const TRAILING_FILLER = /^[\s,]*(?:(?:please|thanks|thank\s+you|too|now|for\s+now)[\s,]*)*$/iu;
const STATE_VERBS = /\s+(?:stays?|remains?|should\s+(?:stay|remain)|must\s+(?:stay|remain)|is|are)\s*$/iu;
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
    /** Whether the slot only exempts what it names from a protection beside it ("leave Bass alone except Keys"). */
    exempts: boolean;
    /** Whether `otherwise` closes or follows the protection: it keeps everything but the request's own targets. */
    otherwise: boolean;
    /** The state verb a negation governs ("don't mute"): the slot keeps only that state of what it names. */
    stateVerb: string | null;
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

/** An instruction verb cuts a clause only where a new instruction can start, never inside its owner's name. */
function opensInstruction(masked: string, index: number): boolean {
    return (
        opensClause(masked, index) ||
        followsConjunction(masked, index) ||
        masked.slice(0, index).trimEnd().endsWith(',')
    );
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
    return (
        stated.includes(PROJECT_REFERENCE_MASK_GLYPH) ||
        statesTrackPosition(stated) ||
        statesSelectionPhrase(stated) ||
        names.some((name) => name.start >= lead.end && name.end <= index)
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
    return continuesProtectionOwner(masked, event, lead);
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
        pieces.push({ start: cursor, end: Math.max(cursor, event.cutAt), lead, memberSeparators });
        memberSeparators = [];
        if (event.kind === 'cut' || event.kind === 'instruction' || event.kind === 'state-instruction') {
            cursor = event.end;
            lead = null;
        } else {
            cursor = event.index;
            lead = { kind: event.kind, end: event.end, text: masked.slice(event.index, event.end) };
        }
    }
    pieces.push({ start: cursor, end: masked.length, lead, memberSeparators });
    return pieces;
}

type Closer = Range & { word: string };

function readCompleteRange(masked: string, piece: Piece, closer: Closer | null, requiresCloser: boolean): Range | null {
    if (closer === null) {
        if (requiresCloser) {
            return null;
        }
    } else if (!TRAILING_FILLER.test(masked.slice(closer.end, piece.end))) {
        return null;
    }
    return { start: piece.start, end: piece.end };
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
        if (verb === HEADLESS && word === 'intact' && !STATE_VERBS.test(masked.slice(from, from + match.index))) {
            continue;
        }
        return { start: from + match.index, end: closerEnd, word };
    }
    return null;
}

/** The reference a piece protects, and whether a closing word shows it is read as a closed protection. */
function readSlot(masked: string, piece: Piece): Omit<Slot, 'lead' | 'clause'> | null {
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
            exempts: false,
            otherwise: false,
            stateVerb: null,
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
            exempts: false,
            otherwise: false,
            stateVerb: readStateVerb(lead.text),
        };
    }
    const closer = findCloser(masked, lead.end, piece.end, closerPattern, lead.text);
    return {
        start: lead.end,
        end: closer?.start ?? piece.end,
        completeRange: readCompleteRange(masked, piece, closer, true),
        memberSeparators: piece.memberSeparators,
        strict: closer !== null,
        closer: closer?.word ?? null,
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

/** A carve-out of what the request itself does ("other than that", "besides that"), which reads as `otherwise`. */
const CARVE_OUT_OF_REQUEST = /^[\s,]*(?:that|this)[\s,]*$/iu;

/**
 * Whether `otherwise` qualifies a protection: inside it, alone in the piece right before it ("but otherwise
 * leave the Drums alone"), or as a carve-out of the request right before or after it ("other than that leave
 * the Drums alone", "leave the Drums alone besides that").
 */
function readsOtherwise(masked: string, pieces: readonly Piece[], index: number): boolean {
    const isCarveOutOfRequest = (piece: Piece | undefined) =>
        piece?.lead?.kind === 'carve-out' && CARVE_OUT_OF_REQUEST.test(masked.slice(piece.lead.end, piece.end));
    const before = pieces[index - 1];
    const own = pieces[index];
    return (
        (own !== undefined && /\botherwise\b/iu.test(masked.slice(own.start, own.end))) ||
        (before !== undefined && /^[\s,]*otherwise[\s,]*$/iu.test(masked.slice(before.start, before.end))) ||
        isCarveOutOfRequest(before) ||
        isCarveOutOfRequest(pieces[index + 1])
    );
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
        const otherwise = readsOtherwise(masked, pieces, index);
        slots.push({
            ...slot,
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
    startsInstruction: (text: string) => instructionStartPattern.test(` ${text.trimStart()}`),
} as const;
