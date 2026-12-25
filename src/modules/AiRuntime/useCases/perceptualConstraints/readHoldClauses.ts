import {
    AFTER_NON_AND_JOINER,
    AND_JOIN,
    ANY,
    ASSURED_NEGATION,
    ASSURING_LEAD,
    AT,
    CAUSING_VERB,
    CLAUSE_END,
    CLAUSE_OPENING_AHEAD,
    CLAUSE_STOP,
    COMMA_LISTED_JOIN,
    DIRECTION_CLAUSE_STOP,
    DIRECTION_LEAD,
    DIRECTION_LIST,
    DOES_NOT,
    DO_NOT,
    HELD_STATE,
    IN_CLAUSE_CHARACTER,
    KEEP,
    KEEP_VERBS,
    LEAVE_VERB,
    LEFT_STATE,
    LIST_JOIN,
    LIST_JOINER,
    MASK_GLYPH,
    MOVE_LEAD_VERB,
    NEGATION,
    NOT_PERMITTED,
    OBJECT_LIST,
    OBJECT_MEMBERS,
    OBJECT_PREPOSITION,
    OPENING_NEGATION,
    PERMITTED_PERSON,
    PURPOSE_HEAD,
    REQUESTED_NEGATION,
    SCOPE_WORD,
    STRESSED,
    THE,
    THE_SAME,
    TO,
    WANT_NEGATION,
    WANTING_VERB,
    WITHOUT_WORD,
} from './constraintClauseWords';
import {
    APOSTROPHE,
    DIRECTION,
    directionConstraintIds,
    FAMILY_IDS,
    HELD_NOUN_QUALIFIER,
    HOLD_NOUN_WORD,
    LOUDNESS_NOUN_WORD,
    type MeasuredConstraintId,
    NOUN_VERB,
    PASSIVE_MOVE,
    PASSIVE_MOVE_WORD,
    QUALITY_OF,
    QUALITY_VERB,
    QUALITY_VERB_WORD,
    SPLIT_VERB_HEAD,
    SPLIT_VERB_HEAD_WORD,
    SPLIT_VERB_PARTICLE,
    SPLIT_VERB_PARTICLE_WORD,
    UNMEASURED_COMPARATIVE,
    WORD_END,
} from './constraintDirections';
import { matchesOf } from './matchesOf';
import { createModalHoldMatcher } from './matchModalHoldClauses';
import { createDirectionBoundary, matchUnmeasuredMembers, UNMEASURED_START } from './matchUnmeasuredMembers';
import { normalizeObjectName } from './normalizeObjectName';
import { nounConstraintId } from './nounConstraintId';
import { describeUnmeasuredTerms, UNMEASURED_OPENING_MOVE } from './readSkippedTerms';
import { readUnmeasuredTerms } from './readUnmeasuredTerms';

/**
 * One object's holds inside a clause: the holds it states, its object and where that object's words
 * begin. `unreadable` says why the part cannot be held on any one scope. `unmeasured` is the comparative
 * a part moves its object by that no measurement reads, which holds nothing: "punchier".
 */
export type HoldPart = {
    start: number;
    constraintIds: MeasuredConstraintId[];
    object: string | null;
    unreadable: string | null;
    unmeasured: string | null;
};
/** The members a direction list ends on that name no measured quality: why they hold nothing, and where they end. */
export type SkippedMembers = { reason: string; end: number };
/**
 * A clause a measured-hold reader consumed: its own words, the span it covers and its parts, and the
 * unmeasured members its list ended on, which it bounds nothing for.
 */
export type HoldClause = {
    clause: string;
    start: number;
    end: number;
    parts: HoldPart[];
    skipped: SkippedMembers | null;
};

const LIST_TAIL = String.raw`(?:\s+${OBJECT_PREPOSITION}\s+${OBJECT_LIST})?`;
/** The state a held noun may be kept in after it: "keep the level the same". */
const HOLD_SUFFIX = String.raw`(?:\s+${HELD_STATE})?`;
const QUALIFIED = String.raw`(?:${HELD_NOUN_QUALIFIER}\s+)?`;
/**
 * The objects a noun may carry before it, possessive or not, joined as nouns are: "the vocal level",
 * "the vocal and drums level", "the vocal, drums level".
 */
const PRE_MEMBER = String.raw`(?:${MASK_GLYPH}+|(?:${SCOPE_WORD})\b)(?:${APOSTROPHE}s?)?`;
const PRE_LIST = String.raw`${PRE_MEMBER}(?:${AND_JOIN}(?:${THE}\s+)?${PRE_MEMBER})*`;
function holdNoun(word: string): string {
    return String.raw`(?:${PRE_LIST}\s+)?${QUALIFIED}${word}\b`;
}
/** Nouns joined by "and" or commas share the clause's one object: "the width and dynamics of the vocal". */
function nounList(word: string): string {
    return String.raw`(?<nouns>${THE}\s+${holdNoun(word)}(?:${AND_JOIN}(?:${THE}\s+)?${holdNoun(word)})*)`;
}
const NOUN_IN_LIST = new RegExp(
    String.raw`(?:(?<pre>${PRE_LIST})\s+)?${QUALIFIED}(?<noun>${HOLD_NOUN_WORD})\b`,
    'dgiu'
);
/**
 * Another member of the list follows the move, joined as every list is: an object with its own move
 * ("or the vocal brighter", "or the vocal to get wider"), its own causing or level verb ("nor make the
 * vocal quieter", "or lower the bass", "and turn the drums down") or its particle alone ("and the drums
 * down"). A member that is nothing but itself ("nor the vocal") follows a comma, which ends the move.
 */
const NEXT_MOVE_AHEAD = String.raw`(?=${LIST_JOIN}(?!${ANY}\b)(?:${OBJECT_MEMBERS}(?:(?:\s+${TO})?\s+${DIRECTION_LEAD}${DIRECTION}|\s+${SPLIT_VERB_PARTICLE_WORD}${WORD_END})|${CAUSING_VERB}\s|${QUALITY_VERB_WORD}|${SPLIT_VERB_HEAD_WORD}\s))`;
/** A later object with its own move, which a direction clause ends before: "don't make it louder or the vocal quieter". */
const NEXT_DIRECTION_AHEAD = String.raw`(?=${LIST_JOIN}(?!${ANY}\b)${OBJECT_MEMBERS}(?:\s+${TO})?\s+${DIRECTION_LEAD}${DIRECTION})`;
/** Where a move ends: at a clause end, where the next clause opens, or before another member of its list. */
const MOVE_CLAUSE_END = String.raw`(?:${CLAUSE_STOP}|${NEXT_MOVE_AHEAD})`;
/**
 * Where a direction clause ends: at a clause end, where a later object with its own direction joins it,
 * so the "or" in "don't make the vocal brighter or the mix wider" lists the next member rather than
 * running on inside the clause, or before a keep, which opens a clause of its own ("don't make the mix
 * wider keep the vocal bright"), before an ampersand opening one ("don't make the mix wider&keep the
 * vocal bright"), and before unmeasured members ending it.
 */
const DIRECTION_CLAUSE_END = String.raw`(?:${DIRECTION_CLAUSE_STOP}|${NEXT_DIRECTION_AHEAD}|(?=${UNMEASURED_START}))`;
const MEASURED_DIRECTION_CLAUSE = String.raw`${DIRECTION_LEAD}${DIRECTION_LIST}${DIRECTION_CLAUSE_END}`;
/**
 * The direction clause a protection opens on, which may open on a move no measurement reads ("don't make
 * the drums punchier, harsher, or muddier"); a continuation reads only measured moves, its unmeasured
 * members ending the clause as a tail.
 */
const DIRECTION_CORE = String.raw`${DIRECTION_LEAD}(?:${DIRECTION_LIST}|${UNMEASURED_OPENING_MOVE})`;
const DIRECTION_CLAUSE = String.raw`${DIRECTION_CORE}${DIRECTION_CLAUSE_END}`;
const WANT_TAIL = String.raw`(?:\s+${TO})?${STRESSED}\s+${DIRECTION_CORE}`;
const WITHOUT_TAIL = String.raw`${STRESSED}\s+(?=${MOVE_LEAD_VERB}\s)${DIRECTION_CORE}`;
const directionBoundary = createDirectionBoundary(DIRECTION_CORE, { want: WANT_TAIL, without: WITHOUT_TAIL });
const matchModalHoldClauses = createModalHoldMatcher(DIRECTION_CLAUSE, directionBoundary.forText);
/**
 * A later object under the same negation, joined as every list is: "don't make the mix louder, and the
 * vocal quieter", "don't make the mix wider, or the vocal brighter", "don't make it louder, nor make the
 * vocal quieter", "I don't want the drums to get louder or the vocal to get wider".
 */
const DIRECTION_CONTINUATION = new RegExp(
    String.raw`${LIST_JOIN}(?!${ANY}\b)(?:${AFTER_NON_AND_JOINER}${CAUSING_VERB}\s+)?${OBJECT_LIST}(?:\s+${TO})?\s+${MEASURED_DIRECTION_CLAUSE}`,
    'dyiu'
);
/**
 * A later object that restates the request's negation: "make sure the vocal doesn't get louder and the
 * drums don't get punchier".
 */
const RESTATED_CONTINUATION = new RegExp(
    String.raw`${LIST_JOIN}(?!${ANY}\b)${OBJECT_LIST}\s+${ASSURED_NEGATION}\s+${DIRECTION_CLAUSE}`,
    'dyiu'
);
/** A later move under the same negation that names its own level verb: "don't raise the vocal and lower the bass". */
const VERB_CONTINUATION = new RegExp(
    String.raw`${LIST_JOIN}${QUALITY_VERB}(?:\s+(?!${ANY}\b)${OBJECT_LIST})?${MOVE_CLAUSE_END}`,
    'dyiu'
);
/**
 * A later object with no move of its own, which takes the move before it: "don't make the drums louder,
 * nor the vocal", "don't make the vocal louder, plus the drums".
 */
const SHARED_CONTINUATION = new RegExp(
    String.raw`${COMMA_LISTED_JOIN}(?!${ANY}\b)${OBJECT_LIST}(?<shared>)${MOVE_CLAUSE_END}`,
    'dyiu'
);
/** A later object whose level verb is gapped, its particle its own: "don't turn the vocal up and the drums down". */
const GAPPED_CONTINUATION = new RegExp(
    String.raw`${LIST_JOIN}(?!${ANY}\b)${OBJECT_LIST}\s+${SPLIT_VERB_PARTICLE}${MOVE_CLAUSE_END}`,
    'dyiu'
);
/** A later move under the same negation that names its own split level verb: "and turn the drums down". */
const SPLIT_CONTINUATION = new RegExp(
    String.raw`${LIST_JOIN}${SPLIT_VERB_HEAD}\s+(?!${ANY}\b)${OBJECT_LIST}\s+${SPLIT_VERB_PARTICLE}${MOVE_CLAUSE_END}`,
    'dyiu'
);
/**
 * A later noun under the same verb: "keep the level of the vocal and the width of the drums". It
 * names no verb of its own, so it takes the verb of the clause it continues.
 */
const NOUN_CONTINUATION = new RegExp(
    String.raw`${AND_JOIN}${nounList(HOLD_NOUN_WORD)}${LIST_TAIL}${HOLD_SUFFIX}${CLAUSE_END}`,
    'dyiu'
);

type DirMode = 'req' | 'opt' | 'want' | 'without';
type HoldPattern = ({ pattern: RegExp } | { match: (masked: string) => RegExpExecArray[] }) & {
    continuations: readonly RegExp[];
    directionEnd?: DirMode;
};
const holdPattern = (s: string, c: readonly RegExp[], directionEnd?: DirMode): HoldPattern => ({
    pattern: new RegExp(s, 'dgiu'),
    continuations: c,
    directionEnd,
});
const optDir = (src: string, c: readonly RegExp[]) => holdPattern(src, c, 'opt');
const reqDir = (src: string, c: readonly RegExp[]) => holdPattern(src, c, 'req');
const wantDir = (src: string, c: readonly RegExp[]) => holdPattern(src, c, 'want');
const withoutDir = (src: string, c: readonly RegExp[]) => holdPattern(src, c, 'without');

/** What may follow a move named through a comparative or a causing verb: an object with its own move, or one that takes this move. */
const DIRECTION_CONTINUATIONS = [DIRECTION_CONTINUATION, SHARED_CONTINUATION];
/** What may follow a request asked for through "make sure": a later object restating the negation, or any direction continuation. */
const ASSURED_CONTINUATIONS = [RESTATED_CONTINUATION, ...DIRECTION_CONTINUATIONS];
/** What may follow a level verb: another verb, or an object that takes the move before it. */
const VERB_CONTINUATIONS = [VERB_CONTINUATION, SHARED_CONTINUATION];
/** What may follow a split level verb: its own verb, an object with only its particle, or an object that takes the move. */
const SPLIT_CONTINUATIONS = [SPLIT_CONTINUATION, GAPPED_CONTINUATION, SHARED_CONTINUATION];
/** A refused wish with its person and "to" stated, up to the verb or level it wishes for: "I don't want you to". */
const WISH_LEAD = String.raw`\b${WANT_NEGATION}\s+${WANTING_VERB}(?:\s+${PERMITTED_PERSON})?(?:\s+${TO})?${STRESSED}`;
/** An object list standing before the one held noun they share: "the vocal and the reverb level". */
const LISTED_NOUN = String.raw`${OBJECT_LIST}\s+${QUALIFIED}(?<listedNoun>${HOLD_NOUN_WORD})\b`;

/** In reading order: on one span the earlier pattern's reading stands. */
const HOLD_PATTERNS: readonly HoldPattern[] = [
    // "don't make it sound louder", "without making the drums any quieter", "don't make the mix any wider",
    // "don't go louder", "you should really not make it louder", "make sure not to make it louder"
    optDir(
        String.raw`\b(?:${OPENING_NEGATION}|${REQUESTED_NEGATION})\s+${CAUSING_VERB}(?:\s+(?!${ANY}\b)${OBJECT_LIST})?\s+${DIRECTION_CLAUSE}`,
        DIRECTION_CONTINUATIONS
    ),
    // "I don't want it louder", "I don't want the drums to get louder", "I wouldn't want the drums to ever get louder"
    wantDir(
        String.raw`\b${WANT_NEGATION}\s+${WANTING_VERB}(?:\s+(?!${ANY}\b)${OBJECT_LIST})?${WANT_TAIL}${DIRECTION_CLAUSE_END}`,
        DIRECTION_CONTINUATIONS
    ),
    // "I don't want to make the drums wider", "I don't want you to make it louder", "I don't wanna make it louder"
    optDir(
        String.raw`${WISH_LEAD}\s+${CAUSING_VERB}(?:\s+(?!${ANY}\b)${OBJECT_LIST})?\s+${DIRECTION_CLAUSE}`,
        DIRECTION_CONTINUATIONS
    ),
    // "I don't want you to turn the drums up"
    holdPattern(
        String.raw`${WISH_LEAD}\s+${SPLIT_VERB_HEAD}\s+(?!${ANY}\b)${OBJECT_LIST}\s+${SPLIT_VERB_PARTICLE}${MOVE_CLAUSE_END}`,
        SPLIT_CONTINUATIONS
    ),
    // "I don't want you to raise the vocal", "I don't want them to widen the drums"
    holdPattern(
        String.raw`${WISH_LEAD}\s+${QUALITY_VERB}(?:\s+(?!${ANY}\b)${OBJECT_LIST})?${MOVE_CLAUSE_END}`,
        VERB_CONTINUATIONS
    ),
    // "I don't want the drums turned up": a wish refused through the move done to its object
    holdPattern(
        String.raw`\b${WANT_NEGATION}\s+${WANTING_VERB}\s+(?!${ANY}\b)${OBJECT_LIST}\s+${PASSIVE_MOVE}${MOVE_CLAUSE_END}`,
        DIRECTION_CONTINUATIONS
    ),
    // "the mix must not get louder", "the vocal shouldn't be louder", "the drums should never get wider"
    { match: matchModalHoldClauses, continuations: DIRECTION_CONTINUATIONS },
    // "make sure the vocal isn't any louder": after "make sure" a copula negation asks for a bound
    reqDir(
        String.raw`\b${ASSURING_LEAD}\s+${OBJECT_LIST}\s+${ASSURED_NEGATION}\s+${DIRECTION_CLAUSE}`,
        ASSURED_CONTINUATIONS
    ),
    // "without the mix getting louder", "without the drums really getting louder": "without" may name the
    // subject of the move it rules out
    withoutDir(
        String.raw`\b${WITHOUT_WORD}\s+(?!${ANY}\b)${OBJECT_LIST}${WITHOUT_TAIL}${DIRECTION_CLAUSE_END}`,
        DIRECTION_CONTINUATIONS
    ),
    // "add some warmth so it doesn't sound louder": a purpose's "doesn't" or "don't" bounds, even through a linking verb
    reqDir(
        String.raw`${PURPOSE_HEAD}${OBJECT_LIST}\s+(?:${DOES_NOT}|${DO_NOT})\s+${DIRECTION_CLAUSE}`,
        DIRECTION_CONTINUATIONS
    ),
    // "don't raise the level of the drums", "don't change the drums volume", "don't widen the stereo image"
    holdPattern(String.raw`\b${NEGATION}\s+${NOUN_VERB}\s+${nounList(HOLD_NOUN_WORD)}${LIST_TAIL}${CLAUSE_END}`, [
        NOUN_CONTINUATION,
    ]),
    // "don't turn the level of the vocal up"
    holdPattern(
        String.raw`\b${NEGATION}\s+${SPLIT_VERB_HEAD}\s+${nounList(HOLD_NOUN_WORD)}${LIST_TAIL}\s+${SPLIT_VERB_PARTICLE}${CLAUSE_END}`,
        []
    ),
    // "don't turn the vocal up", "without turning it down", "don't turn them all up"
    holdPattern(
        String.raw`\b${OPENING_NEGATION}\s+${SPLIT_VERB_HEAD}\s+(?!${ANY}\b)${OBJECT_LIST}\s+${SPLIT_VERB_PARTICLE}${MOVE_CLAUSE_END}`,
        SPLIT_CONTINUATIONS
    ),
    // "don't widen the drums", "without squashing the mix", "don't raise the vocal", "don't dim the vocal"
    holdPattern(
        String.raw`\b${OPENING_NEGATION}\s+${QUALITY_VERB}(?:\s+(?!${ANY}\b)${OBJECT_LIST})?${MOVE_CLAUSE_END}`,
        VERB_CONTINUATIONS
    ),
    // "keep the overall level the same", "keep the width and dynamics of the vocal", "keep the stereo width"
    holdPattern(
        String.raw`${NOT_PERMITTED}\b${KEEP_VERBS}\s+${nounList(HOLD_NOUN_WORD)}${LIST_TAIL}${HOLD_SUFFIX}${CLAUSE_END}`,
        [NOUN_CONTINUATION]
    ),
    // "keep the Keys at the same level"
    holdPattern(
        String.raw`${NOT_PERMITTED}\b${KEEP}\s+${OBJECT_LIST}\s+${AT}\s+${THE_SAME}\s+${LOUDNESS_NOUN_WORD}${CLAUSE_END}`,
        []
    ),
    // "don't touch the vocal or the drums level": the objects before one level noun they share
    holdPattern(String.raw`\b${NEGATION}\s+${NOUN_VERB}\s+${LISTED_NOUN}${CLAUSE_END}`, []),
    // "keep the vocal and the reverb level", "keep the vocal and the reverb level the same"
    holdPattern(String.raw`${NOT_PERMITTED}\b${KEEP_VERBS}\s+${LISTED_NOUN}${HOLD_SUFFIX}${CLAUSE_END}`, []),
    // "leave the vocal and the reverb level alone"
    holdPattern(String.raw`${NOT_PERMITTED}\b${LEAVE_VERB}\s+${LISTED_NOUN}\s+${LEFT_STATE}${CLAUSE_END}`, []),
];
/**
 * A character of a fallback object: it never crosses a conjunction, a negation or a "please" into the
 * next clause. Those and punctuation are every boundary a readable clause opens or ends at.
 */
const IN_CLAUSE = String.raw`(?:(?!\b${NEGATION}${WORD_END}|${CLAUSE_OPENING_AHEAD})${IN_CLAUSE_CHARACTER})`;
/**
 * A direction clause whose object is no list the reader can read ("don't make the cello part
 * louder"): recorded unsupported rather than held on a guessed scope or dropped.
 */
const UNREADABLE_DIRECTION = new RegExp(
    String.raw`\b${OPENING_NEGATION}\s+${CAUSING_VERB}\s+(?<object>${IN_CLAUSE}+?(?:\s+${LIST_JOINER})?)\s+${MEASURED_DIRECTION_CLAUSE}`,
    'dgiu'
);

function spanText(prompt: string, span: [number, number] | undefined): string | null {
    return span === undefined ? null : prompt.slice(span[0], span[1]);
}

/** The clause's verb, its split particle joined back on: "turn … up" reads as "turn up". */
function verbOf(match: RegExpExecArray): string | undefined {
    const verb = match.groups?.verb;
    const particle = match.groups?.particle;
    if (verb === undefined || particle === undefined) {
        return verb;
    }
    return `${verb} ${particle}`;
}

/** Each held noun the clause's noun list names, with the object word standing before it. */
function nounsOf(match: RegExpExecArray): RegExpExecArray[] {
    return Array.from((match.groups?.nouns ?? '').matchAll(NOUN_IN_LIST));
}

/** Each noun's family under the clause's verb, once each, in the order the nouns name them. */
function nounConstraintIds(nouns: readonly RegExpExecArray[], verb: string | undefined): MeasuredConstraintId[] {
    const ids = nouns.flatMap((noun) => nounConstraintId(noun.groups?.noun ?? '', verb) ?? []);
    return ids.filter((id, index) => ids.indexOf(id) === index);
}

/** An object word standing before one noun of the list, read from the prompt by the list's offsets. */
function preObjectOf(noun: RegExpExecArray, nounsStart: number, prompt: string): string | null {
    const preSpan = noun.indices?.groups?.pre;
    if (preSpan === undefined) {
        return null;
    }
    return prompt.slice(nounsStart + preSpan[0], nounsStart + preSpan[1]);
}

/** Every distinct object the clause names: the "of" tail first, then each object before a noun. */
function nounObjects(match: RegExpExecArray, nouns: readonly RegExpExecArray[], prompt: string): string[] {
    const objects = new Map<string, string>();
    const tail = spanText(prompt, match.indices?.groups?.object);
    if (tail !== null) {
        objects.set(normalizeObjectName(tail), tail);
    }
    const nounsStart = match.indices?.groups?.nouns?.[0];
    if (nounsStart === undefined) {
        return Array.from(objects.values());
    }
    for (const noun of nouns) {
        const pre = preObjectOf(noun, nounsStart, prompt);
        if (pre !== null) {
            objects.set(normalizeObjectName(pre), pre);
        }
    }
    return Array.from(objects.values());
}

/**
 * Each noun's family, and the part's one object: the "of" tail or an object standing before a noun.
 * Two different objects in one part hold no single scope, so the part is unreadable.
 */
function readNounPart(match: RegExpExecArray, verb: string | undefined, prompt: string, clause: string): HoldPart {
    const nouns = nounsOf(match);
    const [object = null, ...others] = nounObjects(match, nouns, prompt);
    return {
        start: match.index,
        constraintIds: nounConstraintIds(nouns, verb),
        object,
        unreadable: others.length > 0 ? `“${clause}” names more than one scope for one hold.` : null,
        unmeasured: null,
    };
}

/**
 * The holds a direction clause states: its directions, or the split verb it moves its object through
 * ("turn … up"), or else the level it keeps ("keep the Keys at the same level").
 */
function directionPartIds(match: RegExpExecArray, head: string | undefined): MeasuredConstraintId[] {
    if (match.groups?.unmeasured !== undefined) {
        const trailing = match.groups.trailing;
        return trailing === undefined ? [] : directionConstraintIds(trailing);
    }
    const direction = match.groups?.direction ?? verbOf(match) ?? gappedVerbOf(match, head);
    return direction === undefined ? [FAMILY_IDS.loudness.held] : directionConstraintIds(direction);
}

/** A later object's own particle on the verb the clause opened with: "turn the vocal up and the drums down". */
function gappedVerbOf(match: RegExpExecArray, head: string | undefined): string | undefined {
    const particle = match.groups?.particle;
    return head === undefined || particle === undefined ? undefined : `${head} ${particle}`;
}

/** One object's hold of the single noun it shares with the objects listed before it: "the vocal and the reverb level". */
function readListedNounPart(match: RegExpExecArray, verb: string | undefined, prompt: string): HoldPart {
    const id = nounConstraintId(match.groups?.listedNoun ?? '', verb);
    return {
        start: match.index,
        constraintIds: id === undefined ? [] : [id],
        object: spanText(prompt, match.indices?.groups?.object),
        unreadable: null,
        unmeasured: null,
    };
}

/** What every part of one clause reads under: the opening verb and its first word, the prompt and the clause quoted. */
type PartLead = { verb: string | undefined; head: string | undefined; prompt: string; clause: string };

function readDirectionPart(match: RegExpExecArray, lead: PartLead, previous: HoldPart | undefined): HoldPart {
    const object = spanText(lead.prompt, match.indices?.groups?.object);
    // An object with no move of its own is held to the move before it.
    if (match.groups?.shared !== undefined && previous !== undefined) {
        const { constraintIds, unmeasured } = previous;
        return { start: match.index, constraintIds, object, unreadable: null, unmeasured };
    }
    return {
        start: match.index,
        constraintIds: directionPartIds(match, lead.head),
        object,
        unreadable: null,
        unmeasured: match.groups?.unmeasured ?? null,
    };
}

function readPart(match: RegExpExecArray, lead: PartLead, previous: HoldPart | undefined): HoldPart {
    const { prompt, clause } = lead;
    if (match.groups?.nouns !== undefined) {
        return readNounPart(match, lead.verb, prompt, clause);
    }
    if (match.groups?.listedNoun !== undefined) {
        return readListedNounPart(match, lead.verb, prompt);
    }
    return readDirectionPart(match, lead, previous);
}

/** The match and every continuation that follows it under the same verb or negation. */
function withContinuations(
    match: RegExpExecArray,
    continuations: readonly RegExp[],
    masked: string
): RegExpExecArray[] {
    const matches = [match];
    let end = match.index + match[0].length;
    let next = nextContinuation(continuations, end, masked);
    while (next !== null) {
        matches.push(next);
        end = next.index + next[0].length;
        next = nextContinuation(continuations, end, masked);
    }
    return matches;
}

function continuationAt(continuations: readonly RegExp[], at: number, masked: string): RegExpExecArray | null {
    for (const continuation of continuations) {
        continuation.lastIndex = at;
        const raw = continuation.exec(masked);
        if (raw === null) continue;
        const unchecked = continuation !== DIRECTION_CONTINUATION && continuation !== RESTATED_CONTINUATION;
        const valid = unchecked ? raw : directionBoundary.trim(raw, masked);
        if (valid !== null) return valid;
    }
    return null;
}

/**
 * The first continuation, in the order they are listed, that reads right at `end`, or right after the
 * unmeasured members standing there: "or harsher and the drums don't get punchier".
 */
function nextContinuation(continuations: readonly RegExp[], end: number, masked: string): RegExpExecArray | null {
    const direct = continuationAt(continuations, end, masked);
    if (direct !== null) {
        return direct;
    }
    const afterTail = matchUnmeasuredMembers(masked, end) ?? end;
    return afterTail === end ? null : continuationAt(continuations, afterTail, masked);
}

/**
 * The comparatives no measurement reads in a clause, in the order it states them: each part's own, then
 * the members between and after its parts, read on the masked text so a member naming a track with no
 * determiner ("or Verb Bus punchier") is a member. A clause that states one such move and nothing else
 * ("don't make the intro longer") holds nothing and records nothing.
 */
function readUnmeasuredMembers(
    matches: readonly RegExpExecArray[],
    parts: readonly HoldPart[],
    masked: string
): SkippedMembers | null {
    const terms: string[] = [];
    let end = 0;
    for (const [index, match] of matches.entries()) {
        const own = parts[index]?.unmeasured ?? null;
        if (own !== null) {
            terms.push(own);
        }
        end = match.index + match[0].length;
        const following = matches[index + 1]?.index ?? matchUnmeasuredMembers(masked, end) ?? end;
        terms.push(...readUnmeasuredTerms(masked.slice(end, following)));
    }
    const listsMoreThanOne = terms.length > 1;
    const statesMeasuredMove = parts.some((part) => part.unmeasured === null || part.constraintIds.length > 0);
    if (terms.length === 0 || !(listsMoreThanOne || statesMeasuredMove)) {
        return null;
    }
    // A later object that takes the move before it repeats that move's term.
    return { reason: describeUnmeasuredTerms([...new Set(terms)]), end: matchUnmeasuredMembers(masked, end) ?? end };
}

/**
 * Every part reads under the opening match's verb, which a continuation never restates. A
 * continuation with no object of its own shares the object before it ("the level and, the width").
 */
function readHoldMatch(matches: readonly RegExpExecArray[], masked: string, prompt: string): HoldClause {
    const [first] = matches;
    const last = matches.at(-1);
    const start = first?.index ?? 0;
    const end = last === undefined ? start : last.index + last[0].length;
    const clause = prompt.slice(start, end).trim();
    const lead = { verb: first === undefined ? undefined : verbOf(first), head: first?.groups?.verb, prompt, clause };
    const parts: HoldPart[] = [];
    for (const match of matches) {
        const inherited = parts.at(-1);
        const part = readPart(match, lead, inherited);
        parts.push(part.object === null && inherited !== undefined ? { ...part, object: inherited.object } : part);
    }
    return { clause, start, end, parts, skipped: readUnmeasuredMembers(matches, parts, masked) };
}

function readUnreadableDirection(match: RegExpExecArray, masked: string, prompt: string): HoldClause {
    const hold = readHoldMatch([match], masked, prompt);
    const object = spanText(prompt, match.indices?.groups?.object) ?? '';
    return {
        ...hold,
        parts: hold.parts.map((part) => {
            const qualities = Array.from(new Set(part.constraintIds.map((id) => QUALITY_OF[id]))).join(' and ');
            return { ...part, unreadable: `“${object}” names no track or mix whose ${qualities} can be measured.` };
        }),
    };
}

/**
 * Every hold pattern, the unreadable fallback included, requires a direction, a quality verb, a split
 * verb, a held noun or a comparative no measurement reads, so a request naming none holds nothing and
 * never pays to compile the patterns.
 */
const HOLD_WORD = new RegExp(
    String.raw`${DIRECTION}|${UNMEASURED_COMPARATIVE}|${QUALITY_VERB}|${PASSIVE_MOVE_WORD}|${SPLIT_VERB_HEAD_WORD}|${HOLD_NOUN_WORD}|${LOUDNESS_NOUN_WORD}`,
    'iu'
);

/** Every measured-hold clause in the order it appears, never two over one span, a readable one first. */
export function readHoldClauses(masked: string, prompt: string): HoldClause[] {
    if (!HOLD_WORD.test(masked)) {
        return [];
    }
    const read = (found: RegExpExecArray[], entry: HoldPattern) =>
        (entry.directionEnd ? directionBoundary.trimAll(found, masked, entry.directionEnd) : found).map((match) =>
            readHoldMatch(withContinuations(match, entry.continuations, masked), masked, prompt)
        );
    const readable = HOLD_PATTERNS.flatMap((entry) =>
        read('match' in entry ? entry.match(masked) : matchesOf(entry.pattern, masked), entry)
    );
    const unreadable = directionBoundary
        .trimAll(matchesOf(UNREADABLE_DIRECTION, masked), masked)
        .map((m) => readUnreadableDirection(m, masked, prompt));
    // No readable clause opens or ends inside a fallback object, so the two overlap only by sharing a
    // start, where the stable sort keeps the readable clause, which comes first.
    const clauses = readable.concat(unreadable).toSorted((left, right) => left.start - right.start);
    return clauses.filter(
        (clause, index) =>
            !clauses.slice(0, index).some((other) => other.start < clause.end && clause.start < other.end)
    );
}
