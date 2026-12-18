import {
    ABILITY_LIMIT_AHEAD,
    AFTER_NON_AND_JOINER,
    AND_JOIN,
    ANY,
    APPEARING_VERB,
    ASSURED_NEGATION,
    ASSURING_LEAD,
    AT,
    CAUSING_VERB,
    CLAUSE_END,
    CLAUSE_HEAD,
    CLAUSE_OPENING_AHEAD,
    CLAUSE_STOP,
    COMMA_LISTED_JOIN,
    DIRECTION_CLAUSE_STOP,
    DIRECTION_LEAD,
    DIRECTION_LIST,
    DO_NOT,
    DOES_NOT,
    HELD_STATE,
    IN_CLAUSE_CHARACTER,
    KEEP,
    KEEP_VERBS,
    LEADING_THAT,
    LEAVE_VERB,
    LEFT_STATE,
    LINKING_VERB,
    LIST_JOIN,
    LIST_JOINER,
    LISTED_MOVE,
    MASK_GLYPH,
    MODAL_NEGATION,
    MOVE_JOIN,
    MOVE_LEAD_VERB,
    NEGATION,
    NOT_PERMITTED,
    OBJECT_LIST,
    OBJECT_MEMBER,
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
    TRAILING_STRESSED,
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
import { normalizeObjectName } from './normalizeObjectName';
import { nounConstraintId } from './nounConstraintId';
import {
    CONTINUATION_MOVES,
    describeUnmeasuredTerms,
    NEXT_DIRECTION_AHEAD,
    OPENING_MOVES,
    UNMEASURED_MEMBERS,
} from './readSkippedTerms';
import { readUnmeasuredTerms } from './readUnmeasuredTerms';
import { readUnmeasuredWords } from './readUnmeasuredWords';

/**
 * One object's holds inside a clause: the holds it states, its object and where that object's words
 * begin. `unreadable` says why the part cannot be held on any one scope. `unmeasured` lists the
 * comparatives a part moves its object by that no measurement reads, which hold nothing: "punchier".
 * It is empty when the part names none.
 */
export type HoldPart = {
    start: number;
    constraintIds: MeasuredConstraintId[];
    object: string | null;
    unreadable: string | null;
    unmeasured: readonly string[];
};
/**
 * The members a clause's direction list holds, between its parts or after them, that name no measured
 * quality: why they hold nothing, and where they end.
 */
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
const UNMEASURED_LIST_END = String.raw`(?=${UNMEASURED_MEMBERS})`;
/**
 * Another member of the list follows the move, joined as every list is: an object with its own move
 * ("or the vocal brighter", "or the vocal to get wider"), its own causing or level verb ("nor make the
 * vocal quieter", "or lower the bass", "and turn the drums down") or its particle alone ("and the drums
 * down"). A member that is nothing but itself ("nor the vocal") follows a comma, which ends the move.
 */
const NEXT_MOVE_AHEAD = String.raw`(?=${LIST_JOIN}(?!${ANY}\b)(?:${OBJECT_MEMBERS}(?:(?:\s+${TO})?\s+${DIRECTION_LEAD}${DIRECTION}|\s+${SPLIT_VERB_PARTICLE_WORD}${WORD_END})|${CAUSING_VERB}\s|${QUALITY_VERB_WORD}|${SPLIT_VERB_HEAD_WORD}\s))`;
/** Where a move ends: at a clause end, where the next clause opens, or before another member of its list. */
const MOVE_CLAUSE_END = String.raw`(?:${CLAUSE_STOP}|${NEXT_MOVE_AHEAD})`;
const SKIPPED_MEMBERS = new RegExp(UNMEASURED_MEMBERS, 'dyiu');
/**
 * Where a direction clause ends: at a clause end, where a later object with its own direction joins it,
 * so the "or" in "don't make the vocal brighter or the mix wider" lists the next member rather than
 * running on inside the clause, or before a keep, which opens a clause of its own ("don't make the mix
 * wider keep the vocal bright"), before an ampersand opening one ("don't make the mix wider&keep the
 * vocal bright"), and before unmeasured members ending it.
 */
const DIRECTION_CLAUSE_END = String.raw`(?:${DIRECTION_CLAUSE_STOP}|${NEXT_DIRECTION_AHEAD}|${UNMEASURED_LIST_END})`;
const MEASURED_DIRECTION_CLAUSE = String.raw`${DIRECTION_LEAD}${DIRECTION_LIST}${DIRECTION_CLAUSE_END}`;
/**
 * The direction clause a protection opens on, which may open on any mix of measured moves and moves no
 * measurement reads ("don't make the drums punchier, harsher, or louder").
 */
const DIRECTION_CLAUSE = String.raw`${DIRECTION_LEAD}${OPENING_MOVES}${DIRECTION_CLAUSE_END}`;
/**
 * The direction clause straight after the negation a modal or a purpose opens a clause with ("the vocal
 * mustn't get louder"). A later object restating the negation reads `RESTATED_DIRECTION_CLAUSE` instead.
 * No causing verb stands before it, so a bare "-er" word right after the negation is a verb or noun
 * ("the drums don't matter"), never a move: an unmeasured move opens only through its lead verb. After
 * "make sure" a copula is the move's own verb ("isn't punchier"), so those patterns keep the plain
 * direction clause. A bare "-er" word still opens a list that goes on to a measured move ("the vocal
 * mustn't matter or louder" bounds the vocal and records the clause once, as main reads it). A bare
 * "-er" word that a join and a later object with its own measured move follow is a move of its own list
 * ("the vocal mustn't suffer or the drums get louder"), the later object's shape `NEXT_DIRECTION_AHEAD` reads.
 * So is one a join and a causing verb follow ("the vocal mustn't suffer, or make the drums louder").
 */
const SUBJECT_DIRECTION_CLAUSE = String.raw`(?=${MOVE_LEAD_VERB}\s|(?:${ANY}\s+)?(?:(?!${UNMEASURED_COMPARATIVE})|(?:${LISTED_MOVE}${MOVE_JOIN})+${DIRECTION}|${UNMEASURED_COMPARATIVE}(?:${NEXT_DIRECTION_AHEAD}|(?=${LIST_JOIN}(?!${ANY}\b)${CAUSING_VERB}\s))))${DIRECTION_CLAUSE}`;
/** The direction clause a later object continues with: any mix of moves holding at least one measured move. */
const CONTINUATION_DIRECTION_CLAUSE = String.raw`${DIRECTION_LEAD}${CONTINUATION_MOVES}${DIRECTION_CLAUSE_END}`;
/**
 * A later object under the same negation, joined as every list is: "don't make the mix louder, and the
 * vocal quieter", "don't make the mix wider, or the vocal brighter", "don't make it louder, nor make the
 * vocal quieter", "I don't want the drums to get louder or the vocal to get wider".
 */
const DIRECTION_CONTINUATION = new RegExp(
    String.raw`${LIST_JOIN}(?!${ANY}\b)(?:${AFTER_NON_AND_JOINER}${CAUSING_VERB}\s+)?${OBJECT_LIST}(?:\s+${TO})?\s+${CONTINUATION_DIRECTION_CLAUSE}`,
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
/**
 * The object a restated negation names: one object, never a list ("the bass and the drums"), so a shared
 * member before the restatement ("nor the bass, and the drums mustn't get harsher") stays beside the move
 * it shares.
 */
const RESTATED_OBJECT = String.raw`(?<object>${OBJECT_MEMBER})`;
/**
 * The direction clause after a restated modal or purpose negation: it opens through a move lead verb
 * ("mustn't get louder", "don't get punchier"), never through a bare "-er" word, a verb or noun there
 * ("the drums don't matter or louder"), and never through a causing verb, which a later member of the
 * list carries ("don't matter, or make the bass punchier").
 */
const RESTATED_DIRECTION_CLAUSE = String.raw`(?=${MOVE_LEAD_VERB}\s)${DIRECTION_CLAUSE}`;
/**
 * A later object that restates a modal negation on one object through a move lead verb: "the vocal
 * mustn't get louder and the drums mustn't get punchier".
 */
const MODAL_RESTATED_CONTINUATION = new RegExp(
    String.raw`${LIST_JOIN}(?!${ANY}\b)${RESTATED_OBJECT}${STRESSED}\s+(?!${ABILITY_LIMIT_AHEAD})${MODAL_NEGATION}\s+${RESTATED_DIRECTION_CLAUSE}(?<restated>)`,
    'dyiu'
);
/**
 * A later object that restates a purpose's negation on one object through a move lead verb: "so the
 * vocal doesn't get louder and the drums don't get punchier". The purpose's own "doesn't" is no assured
 * negation, so it is restated as either.
 */
const PURPOSE_RESTATED_CONTINUATION = new RegExp(
    String.raw`${LIST_JOIN}(?!${ANY}\b)${RESTATED_OBJECT}${STRESSED}\s+(?:${DOES_NOT}|${DO_NOT})${STRESSED}\s+${RESTATED_DIRECTION_CLAUSE}(?<restated>)`,
    'dyiu'
);
/**
 * A later object that restates a modal negation as a plain "don't", on one object through a move lead
 * verb: "the vocal mustn't get louder and the drums don't get punchier". Without a purpose or "make sure"
 * before it, a "don't" through a linking or appearing verb describes the sound ("the drums don't sound
 * louder") and states no bound.
 */
const MODAL_PLAIN_RESTATED_CONTINUATION = new RegExp(
    String.raw`${LIST_JOIN}(?!${ANY}\b)${RESTATED_OBJECT}${STRESSED}\s+(?:${DOES_NOT}|${DO_NOT})${STRESSED}\s+(?!(?:${LINKING_VERB}|${APPEARING_VERB})\b)${RESTATED_DIRECTION_CLAUSE}(?<restated>)`,
    'dyiu'
);
/**
 * The restated continuations, which carry an empty `restated` group. A restatement follows only the
 * opening part or another restated part: once a chain has taken any other continuation ("nor the bass"),
 * the restated ones are no longer tried, so "mustn't get louder, and the drums and the bass mustn't appear
 * brighter" ends at "the drums" and the text after it reads as main reads it.
 */
const RESTATED_CONTINUATIONS: ReadonlySet<RegExp> = new Set([
    MODAL_RESTATED_CONTINUATION,
    PURPOSE_RESTATED_CONTINUATION,
    MODAL_PLAIN_RESTATED_CONTINUATION,
]);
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
/**
 * A member that follows a shared part with a direction of its own, measured or not, which no continuation
 * reads: the "or louder" of "don't make the drums punchier, nor the drums, or louder".
 */
const MEMBER_AFTER_SHARED = new RegExp(String.raw`${MOVE_JOIN}(?:${DIRECTION}|${UNMEASURED_COMPARATIVE})`, 'yiu');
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

type HoldPattern = { pattern: RegExp; continuations: readonly RegExp[] };

function holdPattern(source: string, continuations: readonly RegExp[]): HoldPattern {
    return { pattern: new RegExp(source, 'dgiu'), continuations };
}

/** What may follow a move named through a comparative or a causing verb: an object with its own move, or one that takes this move. */
const DIRECTION_CONTINUATIONS = [DIRECTION_CONTINUATION, SHARED_CONTINUATION];
/** What may follow a request asked for through "make sure": a later object restating the negation, or any direction continuation. */
const ASSURED_CONTINUATIONS = [RESTATED_CONTINUATION, ...DIRECTION_CONTINUATIONS];
/**
 * What may follow a modal negation: a later object restating it, in its own modal or as a plain "don't"
 * (a "doesn't" the modal pattern reads on the same span as the purpose's) through no linking or
 * appearing verb, or any direction continuation.
 */
const MODAL_CONTINUATIONS = [
    MODAL_RESTATED_CONTINUATION,
    MODAL_PLAIN_RESTATED_CONTINUATION,
    ...DIRECTION_CONTINUATIONS,
];
/** What may follow a purpose's negation: a later object restating it, or any direction continuation. */
const PURPOSE_CONTINUATIONS = [PURPOSE_RESTATED_CONTINUATION, ...DIRECTION_CONTINUATIONS];
/**
 * What may follow a purpose's "doesn't": a later object restating a modal negation, or the purpose's own
 * continuations, whose plain "don't" may go through a linking verb.
 */
const PURPOSE_LED_CONTINUATIONS = [MODAL_RESTATED_CONTINUATION, ...PURPOSE_CONTINUATIONS];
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
    holdPattern(
        String.raw`\b(?:${OPENING_NEGATION}|${REQUESTED_NEGATION})\s+${CAUSING_VERB}(?:\s+(?!${ANY}\b)${OBJECT_LIST})?\s+${DIRECTION_CLAUSE}`,
        DIRECTION_CONTINUATIONS
    ),
    // "I don't want it louder", "I don't want the drums to get louder", "I wouldn't want the drums to ever get louder"
    holdPattern(
        String.raw`\b${WANT_NEGATION}\s+${WANTING_VERB}(?:\s+(?!${ANY}\b)${OBJECT_LIST})?(?:\s+${TO})?${STRESSED}\s+${DIRECTION_CLAUSE}`,
        DIRECTION_CONTINUATIONS
    ),
    // "I don't want to make the drums wider", "I don't want you to make it louder", "I don't wanna make it louder"
    holdPattern(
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
    // "add some warmth so it doesn't sound louder": a purpose's "doesn't" bounds, even through a linking verb.
    // It stands before the modal reading, which opens on the same span when no linking verb follows, so a
    // purpose's chain keeps its linking verbs, which a modal's does not. The opening takes no stressing
    // adverb after "doesn't" ("so the vocal doesn't ever get louder"), as main reads it
    holdPattern(
        String.raw`${PURPOSE_HEAD}${OBJECT_LIST}\s+${DOES_NOT}\s+${SUBJECT_DIRECTION_CLAUSE}`,
        PURPOSE_LED_CONTINUATIONS
    ),
    // "the mix must not get louder", "the vocal shouldn't be louder", "the drums should never get wider"
    holdPattern(
        String.raw`${CLAUSE_HEAD}${OBJECT_LIST}\s+(?!${ABILITY_LIMIT_AHEAD})${MODAL_NEGATION}\s+${SUBJECT_DIRECTION_CLAUSE}`,
        MODAL_CONTINUATIONS
    ),
    // "the vocal can't get any punchier and the drums can't get louder": an ability's limit neither restates nor is restated
    holdPattern(
        String.raw`${CLAUSE_HEAD}${OBJECT_LIST}\s+${ABILITY_LIMIT_AHEAD}${MODAL_NEGATION}\s+${SUBJECT_DIRECTION_CLAUSE}`,
        DIRECTION_CONTINUATIONS
    ),
    // "make sure the vocal isn't any louder": after "make sure" a copula negation asks for a bound
    holdPattern(
        String.raw`\b${ASSURING_LEAD}\s+${OBJECT_LIST}\s+(?!${ABILITY_LIMIT_AHEAD})${ASSURED_NEGATION}\s+${DIRECTION_CLAUSE}`,
        ASSURED_CONTINUATIONS
    ),
    holdPattern(
        String.raw`\b${ASSURING_LEAD}\s+${OBJECT_LIST}\s+${ABILITY_LIMIT_AHEAD}${ASSURED_NEGATION}\s+${DIRECTION_CLAUSE}`,
        ASSURED_CONTINUATIONS
    ),
    // "without the mix getting louder", "without the drums really getting louder": "without" may name the
    // subject of the move it rules out
    holdPattern(
        String.raw`\b${WITHOUT_WORD}\s+(?!${ANY}\b)${OBJECT_LIST}${STRESSED}\s+(?=${MOVE_LEAD_VERB}\s)${DIRECTION_CLAUSE}`,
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
        unmeasured: [],
    };
}

/**
 * The holds a direction clause states: its directions, or the split verb it moves its object through
 * ("turn … up"), or else the level it keeps ("keep the Keys at the same level").
 */
function directionPartIds(match: RegExpExecArray, head: string | undefined): MeasuredConstraintId[] {
    const moves = match.groups?.moves;
    if (moves !== undefined) {
        return directionConstraintIds(moves, true);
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
        unmeasured: [],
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
        unmeasured: readUnmeasuredWords(match.groups?.moves ?? ''),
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

/** The continuation reading after `end`; `restatedOnly` holds while the chain has taken no continuation but restated ones. */
type NextContinuation = (end: number, restatedOnly: boolean) => RegExpExecArray | null;

/** Whether a chain that has taken only restated continuations still has, after `next`. */
function staysRestatedOnly(restatedOnly: boolean, next: RegExpExecArray): boolean {
    return restatedOnly && next.groups?.restated !== undefined;
}

/** The match and every continuation that follows it under the same verb or negation. */
function withContinuations(match: RegExpExecArray, nextAfter: NextContinuation): RegExpExecArray[] {
    const matches = [match];
    let end = match.index + match[0].length;
    let restatedOnly = true;
    let next = nextAfter(end, restatedOnly);
    while (next !== null) {
        matches.push(next);
        restatedOnly = staysRestatedOnly(restatedOnly, next);
        end = next.index + next[0].length;
        next = nextAfter(end, restatedOnly);
    }
    return matches;
}

/** A position and whether the chain at it is restated-only, as one memo key. */
function chainKey(end: number, restatedOnly: boolean): number {
    return end * 2 + (restatedOnly ? 1 : 0);
}

/** The continuation reading after `end`, remembered per position and chain state: chains opened inside one another share their tails. */
function rememberNextContinuation(continuations: readonly RegExp[], masked: string): NextContinuation {
    const known = new Map<number, RegExpExecArray | null>();
    return (end, restatedOnly) => {
        const key = chainKey(end, restatedOnly);
        if (!known.has(key)) {
            known.set(key, nextContinuation(continuations, end, masked, restatedOnly));
        }
        return known.get(key) ?? null;
    };
}

/** Where the unmeasured members the list ends on at `end` stop, or `end` when it names none. */
function skipUnmeasuredMembers(masked: string, end: number): number {
    SKIPPED_MEMBERS.lastIndex = end;
    const tail = SKIPPED_MEMBERS.exec(masked);
    return tail === null ? end : end + tail[0].length;
}

function continuationAt(
    continuations: readonly RegExp[],
    at: number,
    masked: string,
    restatedOnly: boolean
): RegExpExecArray | null {
    for (const continuation of continuations) {
        if (!restatedOnly && RESTATED_CONTINUATIONS.has(continuation)) {
            continue;
        }
        continuation.lastIndex = at;
        const next = continuation.exec(masked);
        if (next !== null) {
            return next;
        }
    }
    return null;
}

/**
 * The first continuation, in the order they are listed, that reads right after the unmeasured members
 * standing at `end` ("or harsher and the drums don't get punchier"), else right at `end`. The members
 * come first because an object member holds words no measurement reads, so read at `end` the object of
 * "the drums punchier or the bass louder" would run on through "punchier or the bass". Restated
 * continuations are tried only while `restatedOnly` holds.
 */
function nextContinuation(
    continuations: readonly RegExp[],
    end: number,
    masked: string,
    restatedOnly: boolean
): RegExpExecArray | null {
    const afterTail = skipUnmeasuredMembers(masked, end);
    const afterMembers = afterTail === end ? null : continuationAt(continuations, afterTail, masked, restatedOnly);
    return afterMembers ?? continuationAt(continuations, end, masked, restatedOnly);
}

/**
 * A member's object as members are compared: its name as tracks are matched, with the "that" a "so that"
 * opening leaves on the first part's object read off that normalized name (#8619), for every member alike,
 * so "so that the drums mustn't ..." and its restatement on "the drums" name one object.
 */
function memberObjectKey(object: string): string {
    // The second pass drops the determiner the "that" stood before ("that the drums"). A first part keeps
    // a stressing adverb written before its negation ("the drums really"), which a restated object drops.
    const named = normalizeObjectName(object).replace(LEADING_THAT, '').replace(TRAILING_STRESSED, '');
    return normalizeObjectName(named);
}

/**
 * Adds a part's terms to the clause's terms and its members to `partMembers`. A part sharing the previous
 * part's list ("nor the drums") adds no term. A member is a term on one object, compared by its name as
 * tracks are matched, so one term restated on one object is one member. Only more than one member is
 * read, so counting stops there, which keeps a long shared list linear.
 */
function addPartMembers(part: HoldPart, previous: HoldPart | undefined, terms: Set<string>, partMembers: Set<string>) {
    if (part.unmeasured !== previous?.unmeasured) {
        for (const term of part.unmeasured) {
            terms.add(term);
        }
    }
    const objectKey = memberObjectKey(part.object ?? '');
    for (const term of part.unmeasured) {
        if (partMembers.size > 1) {
            return;
        }
        partMembers.add(`${objectKey}\u0000${term}`);
    }
}

/** A shared part takes the move before it, so a member after it is beside that move, as one after any part is. */
function hasMemberAfterShared(matches: readonly RegExpExecArray[], masked: string, end: number): boolean {
    if (matches.at(-1)?.groups?.shared === undefined) {
        return false;
    }
    MEMBER_AFTER_SHARED.lastIndex = end;
    return MEMBER_AFTER_SHARED.test(masked);
}

/**
 * The comparatives no measurement reads in a clause, in the order it states them: each part's own, then
 * the members between and after its parts, read on the masked text so a member naming a track with no
 * determiner ("or Verb Bus punchier") is a member.
 *
 * One unmeasured move on one object records nothing ("don't make the intro longer", "don't make the
 * vocal harsher"): any "-er" word counts as unmeasured, and an unsupported goal blocks Confirm, so
 * recording a lone one would block ordinary edits. A clause that lists them records once, quoting the
 * clause through its end: more than one unmeasured term, a later part or object ("punchier, nor the
 * vocal"), or a measured move beside the unmeasured one ("punchier or louder"). One term restated on the
 * same object ("the drums mustn't get punchier and the drums mustn't get punchier") is still one lone move.
 */
function readUnmeasuredMembers(
    matches: readonly RegExpExecArray[],
    parts: readonly HoldPart[],
    masked: string
): SkippedMembers | null {
    // Terms in first-appearance order.
    const terms = new Set<string>();
    // A trailing member names an object that no part carries, so with any part beside it the clause lists
    // more than one. The list only decides when no part states a measured move, and then every part
    // carries a term.
    const partMembers = new Set<string>();
    let hasTrailingMember = false;
    let end = 0;
    for (const [index, match] of matches.entries()) {
        const part = parts[index];
        if (part !== undefined) {
            addPartMembers(part, parts[index - 1], terms, partMembers);
        }
        end = match.index + match[0].length;
        const following = matches[index + 1]?.index ?? skipUnmeasuredMembers(masked, end);
        for (const term of readUnmeasuredTerms(masked.slice(end, following))) {
            terms.add(term);
            hasTrailingMember = true;
        }
    }
    const listsMoreThanOne = partMembers.size > 1 || hasTrailingMember || hasMemberAfterShared(matches, masked, end);
    const statesMeasuredMove = parts.some((part) => part.unmeasured.length === 0 || part.constraintIds.length > 0);
    if (terms.size === 0 || !(listsMoreThanOne || statesMeasuredMove)) {
        return null;
    }
    // A later object that takes the move before it repeats that move's term.
    return { reason: describeUnmeasuredTerms([...terms]), end: skipUnmeasuredMembers(masked, end) };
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
    const lead: PartLead = {
        verb: first === undefined ? undefined : verbOf(first),
        head: first?.groups?.verb,
        prompt,
        clause,
    };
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

/** A clause's span, which the overlap filter compares, and the read that builds the clause only if it survives. */
type ClauseCandidate = { start: number; end: number; read: () => HoldClause };

/**
 * The end of the continuation chain that opens at `from`, remembered along the path walked: chains that
 * open inside one another end together, so each position and chain state is walked once.
 */
function rememberChainEnd(nextAfter: NextContinuation): (from: number) => number {
    const chainEnds = new Map<number, number>();
    return (from) => {
        const path: number[] = [];
        let end = from;
        let restatedOnly = true;
        let known = chainEnds.get(chainKey(end, restatedOnly));
        while (known === undefined) {
            path.push(chainKey(end, restatedOnly));
            const next = nextAfter(end, restatedOnly);
            if (next === null) {
                known = end;
            } else {
                restatedOnly = staysRestatedOnly(restatedOnly, next);
                end = next.index + next[0].length;
                known = chainEnds.get(chainKey(end, restatedOnly));
            }
        }
        for (const visited of path) {
            chainEnds.set(visited, known);
        }
        return known;
    };
}

/**
 * Every clause one pattern opens, each with its continuations. A clause's span is its first match's start
 * and its last continuation's end, exactly as `readHoldMatch` states them, so the overlap filter sees
 * every clause, a covered one included, without reading any that it drops: a request repeating one
 * restated move opens a clause at every repetition, each running to the end of the prompt.
 */
function patternCandidates({ pattern, continuations }: HoldPattern, masked: string, prompt: string): ClauseCandidate[] {
    const nextAfter = rememberNextContinuation(continuations, masked);
    const chainEnd = rememberChainEnd(nextAfter);
    return matchesOf(pattern, masked).map((match) => ({
        start: match.index,
        end: chainEnd(match.index + match[0].length),
        read: () => readHoldMatch(withContinuations(match, nextAfter), masked, prompt),
    }));
}

/**
 * Every measured-hold clause in the order it appears, never two over one span, a readable one first. A
 * clause an earlier dropped clause covered is read when no kept clause covers it.
 */
export function readHoldClauses(masked: string, prompt: string): HoldClause[] {
    if (!HOLD_WORD.test(masked)) {
        return [];
    }
    const readable = HOLD_PATTERNS.flatMap((holdPattern) => patternCandidates(holdPattern, masked, prompt));
    const unreadable = matchesOf(UNREADABLE_DIRECTION, masked).map((match) => ({
        start: match.index,
        end: match.index + match[0].length,
        read: () => readUnreadableDirection(match, masked, prompt),
    }));
    // No readable clause opens or ends inside a fallback object, so the two overlap only by sharing a
    // start, where the stable sort keeps the readable clause, which comes first.
    const candidates = readable.concat(unreadable).toSorted((left, right) => left.start - right.start);
    return keepUncovered(candidates).map((candidate) => candidate.read());
}

/**
 * The candidates no kept candidate covers. They are sorted by start, so a candidate overlaps a kept one only
 * when it starts before the largest end kept so far; a clause an earlier dropped clause covered is read
 * when no kept clause covers it.
 */
function keepUncovered(candidates: readonly ClauseCandidate[]): ClauseCandidate[] {
    const kept: ClauseCandidate[] = [];
    let keptEnd = 0;
    for (const candidate of candidates) {
        if (candidate.start >= keptEnd) {
            kept.push(candidate);
            keptEnd = candidate.end;
        }
    }
    return kept;
}
