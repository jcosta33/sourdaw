import { type SemanticCommandListRoleFamily } from '../../models/SemanticCommandList';
import { PROJECT_REFERENCE_MASK_GLYPH } from '../agentReference/groundingStrategies/maskProjectReferences';

import {
    APOSTROPHE,
    COMPARATIVE_WORDS,
    DIRECTION,
    NOUN_VERB_ING,
    UNMEASURED_COMPARATIVE,
    WHOLE_WORD_END,
    WORD_END,
} from './constraintDirections';
import { HYPHEN_OR_SPACE, words } from './words';

/**
 * The clause words every constraint reader shares, each vocabulary stated here once: scope words,
 * determiners, clause boundaries, negations, the verbs a clause turns on, and the object grammar.
 */

export const MIX_WORDS = new Set(['mix', 'whole mix', 'song', 'whole song', 'project', 'master', 'master bus']);
export const ROLE_WORDS: ReadonlyMap<string, SemanticCommandListRoleFamily> = new Map([
    ['vocal', 'vocal'],
    ['vocals', 'vocal'],
    ['lead vocal', 'vocal'],
    ['lead vocals', 'vocal'],
    ['vox', 'vocal'],
    ['drum', 'drums'],
    ['drums', 'drums'],
    ['bass', 'bass'],
    ['guitar', 'guitar'],
    ['guitars', 'guitar'],
    ['keys', 'keys'],
]);
const IT = 'it';
const MIX_PRONOUN_WORDS = [IT, 'everything', 'anything'];
/** The pronouns that hold the mix while the request names no track or role before them. */
export const MIX_PRONOUNS: ReadonlySet<string> = new Set(MIX_PRONOUN_WORDS);
export const MIX_PRONOUN = words(MIX_PRONOUN_WORDS);
/**
 * The plural pronouns, which name no one scope a measured bound can hold: "don't turn them up". An object
 * list holds them as members, so the clause is read and its scope found unresolved, never dropped.
 */
const PLURAL_PRONOUN = String.raw`${words(['them', 'those', 'these'])}(?:\s+all)?`;
/** The role words alone: what makes a later "it" name no single scope. */
export const ROLE_WORD = words(Array.from(ROLE_WORDS.keys()));
/** The role and mix words an object member may open with, longest first, so "lead vocal" is one member. */
export const SCOPE_WORD = words([...ROLE_WORDS.keys(), ...MIX_WORDS]);

/** The brackets opening an aside, which a joining word after one may continue a list across. */
const OPENING_BRACKET_MARKS = String.raw`(\[`;
const OPENING_BRACKET = `[${OPENING_BRACKET_MARKS}]`;
const CLOSING_BRACKET_MARKS = String.raw`)\]`;
const BRACKET_MARKS = `${OPENING_BRACKET_MARKS}${CLOSING_BRACKET_MARKS}`;
/**
 * The marks that end a clause, one character class each way: a mark, and any character but one. A bracket,
 * opening or closing, ends the clause before it, so no word holds one: "keep the vocal bright (and make
 * the drums louder)" holds the vocal's brightness as its unbracketed form does. An aside the clause goes
 * on after is read inside it instead (`readInnerAsides`).
 */
const CLAUSE_MARKS = `,.;:!?${BRACKET_MARKS}`;
export const CLAUSE_PUNCTUATION = `[${CLAUSE_MARKS}]`;
const NOT_CLAUSE_PUNCTUATION = `[^${CLAUSE_MARKS}]`;
/** A character of a word: neither whitespace nor a clause mark. */
export const WORD_CHARACTER = String.raw`[^\s${CLAUSE_MARKS}]`;
/**
 * The ampersand, which is "and" written as a mark: spaced, it ends a clause where "and" does (it is a
 * separator token) and joins a later member wherever "and" joins one ("don't make the mix wider & the
 * vocal brighter"), and unspaced it joins object members ("vocal&drums").
 */
const AMPERSAND = '&';
/** A spaced ampersand: "and" written as a mark. */
export const SPACED_AMPERSAND = String.raw`(?<!\S)${AMPERSAND}(?!\S)`;
/** The marks separating clauses only as a token of their own, since each may join words: "lo-fi", "3–4 dB". */
const TOKEN_SEPARATOR_MARKS = String.raw`\-–${AMPERSAND}/`;
/** An em dash, which joins no word, so it separates clauses spaced or not: "the punch—make the vocal brighter". */
const EM_DASH = '—';
/**
 * What separates two clauses without a clause mark: a dash, ampersand (as "and" ends one) or slash
 * standing as a token of its own ("keep the vocal bright - make the drums wider"), an em dash wherever it
 * stands, or a line break.
 * It is never a word of either.
 */
export const CLAUSE_SEPARATOR = String.raw`(?:(?<!\S)[${TOKEN_SEPARATOR_MARKS}${EM_DASH}]+(?!\S)|${EM_DASH}|[\n\r])`;
/** A character of the same clause: no clause mark and no separator. */
export const SAME_CLAUSE_CHARACTER = String.raw`(?:(?!${CLAUSE_SEPARATOR})${NOT_CLAUSE_PUNCTUATION})`;
/**
 * Whitespace within one line, ending at the next word so a failed continued-move match cannot retry
 * its optional words from every position of a long run.
 */
const SAME_CLAUSE_SPACE = String.raw`(?:(?!${CLAUSE_SEPARATOR})\s)+(?=\S)`;

/** The glyph a masked track name or quotation is read as, one per character. */
export const MASK_GLYPH = PROJECT_REFERENCE_MASK_GLYPH;

const THE_WORD = 'the';
const THAT = 'that';
export const DETERMINER = words([THE_WORD, 'my', 'our', 'this', THAT]);
/** The definite article alone, which a held noun list and a held state open with: "the level", "the same". */
export const THE = words([THE_WORD]);
/** The possessives a continued clause may open with: "and its width". */
export const POSSESSIVE_DETERMINER = words(['its', 'their']);
/** The determiner an object's name is read without: "the vocal" names the vocal. */
export const LEADING_DETERMINER = new RegExp(String.raw`^${DETERMINER}\s+`, 'u');
/** The "that" a "so that" opening leaves at the head of an object's text: "that the drums" (#8619). */
export const LEADING_THAT = new RegExp(String.raw`^${words([THAT])}\s+`, 'iu');
/** A quotation mark or an apostrophe, which an object's name is read without. */
export const QUOTE_MARK = new RegExp(`["“”‘]|${APOSTROPHE}`, 'gu');

const ANY_WORD = 'any';
const SO = 'so';
/** The degree words a comparative or a measured word may carry: "any louder", "too bright", "much louder". */
const PLAIN_DEGREE_WORDS = [ANY_WORD, 'more', 'less', 'too', 'much', SO];
/** The degree words a protection's own clause reads: the plain ones and "a lot louder", "far louder". */
export const DEGREE_WORD = words([
    ...PLAIN_DEGREE_WORDS,
    'a lot',
    'a little',
    'a bit',
    'far',
    'way',
    'slightly',
    'even',
]);
/**
 * The degree words that open a joined clause the net continues a protection into. "a bit louder on the
 * vocal" after "keep the drums as they are" is a request of its own, so only the plain ones continue.
 */
export const OPENING_DEGREE_WORD = words(PLAIN_DEGREE_WORDS);
/** "any" alone, which a comparative may carry ("any wider") and an object never opens with. */
export const ANY = words([ANY_WORD]);

const AND = 'and';
const OR = 'or';
const NOR = 'nor';
const BUT = 'but';
const WHILE = 'while';
const HARD_BOUNDARY_WORDS = [BUT, WHILE, SO, 'then', 'please'];
/** The words that join a later member to the one before it, in every list a clause reads. */
const PLUS = 'plus';
const LISTING_WORDS = [AND, OR, NOR, PLUS, 'as well as'];
/** The words that may stand between two clauses with no mark and join nothing: "um keep the mix wide". */
const FILLER_JOINER = words(['um', 'uh', 'er', 'erm', 'like', 'also', 'plus', 'oh']);
/**
 * The one way a later member joins the one before it, for every list a clause reads: a comma, with or
 * without one of the joining words after it, a clause separator or an opening bracket with one of them
 * after it, or one of those words alone: "the level, and the width", "louder—or brighter", "louder (or
 * brighter)". A separator or bracket with no joining word after it still ends the clause ("the
 * punch—make the vocal brighter").
 */
function joinedBy(joiningWords: string): string {
    return String.raw`(?:\s*,\s*(?:${joiningWords}\s+)?|\s*(?:${CLAUSE_SEPARATOR}|${OPENING_BRACKET})\s*${joiningWords}\s+|\s+${joiningWords}\s+)`;
}
/** Joining words holding "and", which a spaced ampersand also writes: "the level & the width". */
function withAmpersand(joiningWords: string): string {
    return String.raw`(?:${joiningWords}|${AMPERSAND})`;
}
/** A comma or "and" joining a later noun or object to the one before it: "the level, and the width". */
export const AND_JOIN = joinedBy(withAmpersand(words([AND])));
/** The words joining list members: "the vocal and the drums", "louder or brighter". */
export const LIST_JOINER = words(LISTING_WORDS);
/**
 * The joining words that split a clause into segments the net reads apart: "and" and "or". "nor", "plus"
 * and "as well as" join the members of a list a reader reads whole, and split nothing here, so a clause
 * holding one that no reader read is recorded unsupported whole.
 */
export const SEGMENT_JOINER = words([AND, OR]);
/** Not right after a joining word that splits no segment: "nor make the bass louder" continues what "nor" joins. */
export const NOT_AFTER_UNSPLIT_JOINER = String.raw`(?<!\b${words(LISTING_WORDS.filter((word) => word !== AND && word !== OR))}\s+)`;
/**
 * A comma, "and" or "or" joining a later direction or object to the one before it: "brighter, wider, or
 * louder", "don't make the mix wider, or the vocal brighter".
 */
export const LIST_JOIN = joinedBy(withAmpersand(LIST_JOINER));
/**
 * A comma and a joining word, both stated: ", nor the vocal", ", plus the drums". A later member joined
 * only by a joining word, or by a comma alone, may be a clause of its own ("louder plus the vocal").
 */
export const COMMA_LISTED_JOIN = String.raw`\s*,\s*${withAmpersand(LIST_JOINER)}\s+`;
/** Right after a joining word other than "and", which opens no request of its own: "nor make the vocal quieter". */
export const AFTER_NON_AND_JOINER = String.raw`(?<=\b${words(LISTING_WORDS.filter((word) => word !== AND))}\s+)`;
/** A comma, "and" or "but" joining a later kept term to the one before it: "keep the vocal bright but dynamic". */
export const TERM_JOIN = joinedBy(withAmpersand(words([AND, OR, NOR, BUT])));
/** The words that end a clause whatever follows them; "and" and "or" may instead continue a list. */
export const HARD_BOUNDARY_WORD = words(HARD_BOUNDARY_WORDS);
/** The words a readable clause ends at: "or" is not one, since it lists inside a clause. */
const CLAUSE_BOUNDARY_WORD = words([AND, ...HARD_BOUNDARY_WORDS]);
/**
 * Every word that ends a clause or joins the members of a list inside one ("or"), which neither a word
 * of an object member nor a character of a clause short of its boundary holds.
 */
const ANY_BOUNDARY_WORD = words([...LISTING_WORDS, ...HARD_BOUNDARY_WORDS]);
export const CLAUSE_END = String.raw`(?=\s*(?:$|${CLAUSE_PUNCTUATION}|${CLAUSE_SEPARATOR}|\b${CLAUSE_BOUNDARY_WORD}\b))`;
/** Any bracket, opening or closing. */
export const BRACKET = `[${BRACKET_MARKS}]`;
/**
 * A closed aside the clause goes on after: "keep the level (of the vocal) the same", never "… bright
 * (please)". One holding a word that ends a clause whatever follows is none, since read inside its
 * clause that word would end it: "don't make the (please) vocal louder".
 */
export const INNER_ASIDE = String.raw`${OPENING_BRACKET}(?:(?!\b${HARD_BOUNDARY_WORD}\b)[^${BRACKET_MARKS}])*[${CLOSING_BRACKET_MARKS}](?!${CLAUSE_END})`;

/**
 * The object may stand before the verb only at the head of a clause, so it never swallows an earlier clause.
 * An object starts on a word, so the lookbehind is asked only there; asked inside a run of whitespace it
 * would read back over the whole run from every position in it.
 */
export const CLAUSE_HEAD = String.raw`(?=\S)(?<=^|${CLAUSE_PUNCTUATION}\s*|${CLAUSE_SEPARATOR}\s*|\b${CLAUSE_BOUNDARY_WORD}\s+)`;
/** The prepositions an object follows a held noun or the low end by: "the level of the drums". */
const ON_WORD = 'on';
export const OBJECT_PREPOSITION = words(['of', ON_WORD, 'in']);
/**
 * The bracket opening an aside that goes on naming the object before it, closed or not: "keep the
 * brightness (of the vocal)", "don't touch the low end (of the bass".
 */
export const OBJECT_ASIDE_OPENING = String.raw`${OPENING_BRACKET}(?=\s*${OBJECT_PREPOSITION}\b)`;
/** "on" alone, which a keep continuing a move may carry: "keep on widening". */
const ON = words([ON_WORD]);
/** "at", which a level is kept at: "keep the Keys at the same level". */
export const AT = words(['at']);
/** The low end, by either name, its words spaced or hyphenated: "the low end", "the bottom-end". */
export const LOW_END = words(['low end', 'bottom end'], HYPHEN_OR_SPACE);

export const KEEP = words(['keep', 'keeping']);
const PRESERVING_VERB = words(['preserve', 'preserving', 'maintain', 'maintaining', 'retain', 'retaining']);
export const KEEP_VERBS = String.raw`(?:${KEEP}|${PRESERVING_VERB})`;
export const LEAVE_VERB = words(['leave', 'leaving']);
const STOPPING_WORD = words(['stop', 'stopping', 'prevent', 'preventing']);
/**
 * The intents a release may give a keep, stop or prevent up through: "stop caring about keeping …", "stop
 * trying to keep …", "quit worrying about keeping …".
 */
const RELEASED_INTENT = words(['caring about', 'trying to', 'trying', 'bothering to', 'bothering', 'worrying about']);
/** The verbs a "stop" gives up rather than prevents through: "stop keeping …", "stop worrying about …". */
const RELEASED_VERB = String.raw`(?:${KEEP_VERBS}|${STOPPING_WORD}|${LEAVE_VERB}|${RELEASED_INTENT})`;
/**
 * A stop or prevent, never one releasing another keep or stop ("stop keeping the mix from getting
 * wider", "stop preventing …"), which the release reads instead.
 */
export const STOP_VERB = String.raw`${STOPPING_WORD}(?!\s+${RELEASED_VERB}${WORD_END})`;
/** "avoid making it louder" governs what follows as a negation does. */
export const AVOID_VERB = words(['avoid', 'avoiding']);
/** The verbs a subject becomes a level through on its own: "the mix must not get louder", "don't go louder". */
export const BECOMING_VERB = words(['get', 'getting', 'become', 'becoming', 'go', 'going']);
/** The verbs that make a quality become a level ("don't make it louder"), beside those a held noun takes. */
const MAKE_WORD = 'make';
/** "make" alone, the request's own imperative: "don't touch the EQ make the vocal louder". */
export const IMPERATIVE_MAKE = words([MAKE_WORD]);
const MAKING_VERB = words([MAKE_WORD, 'making', 'let', 'letting']);
export const CAUSING_VERB = String.raw`(?:${MAKING_VERB}|${BECOMING_VERB})`;
/**
 * The verb a level is wanted through, which a negation bounds as it bounds a causing verb: "I don't want
 * it louder", "I don't wanna make it louder".
 */
export const WANTING_VERB = words(['want', 'wanting', 'wanna']);
/** The verbs linking a subject to how it sounds: "shouldn't be louder", "sounding bright". */
export const LINKING_VERB = words(['be', 'being', 'sound', 'sounding', 'feel', 'feeling', 'seem', 'seeming']);
/**
 * The linking verbs that describe how a subject sounds as it is: after a subject's "never" they state
 * no bound ("the vocal never sounds louder"), as "doesn't sound brighter" states none.
 */
const DESCRIBING_VERB = words(['sound', 'sounds', 'feel', 'feels', 'seem', 'seems']);
/**
 * The verbs a quality changes into a level through beside "get" and "become": "from going brighter",
 * "the vocal never gets louder".
 */
export const CHANGING_VERB = words([
    'goes',
    'turn',
    'turns',
    'turning',
    'grow',
    'grows',
    'growing',
    'end up',
    'ends up',
    'ending up',
    'gets',
    'becomes',
]);
/** The verbs a quality shows as a level through beside the linking verbs: "from looking brighter". */
const APPEARING_VERB = words([
    'look',
    'looks',
    'looking',
    'appear',
    'appears',
    'appearing',
    'come across',
    'comes across',
    'coming across',
    'sounds',
    'feels',
    'seems',
]);
/**
 * Every verb a move is named through before its direction: "sound louder", "getting wider", "from
 * going brighter", "turning narrower", "coming across darker". The verb is never part of the object.
 */
export const MOVE_LEAD_VERB = String.raw`(?:${LINKING_VERB}|${BECOMING_VERB}|${CHANGING_VERB}|${APPEARING_VERB})`;

const AS_WORD = 'as';
/** "as", which a kept term ("as dynamic") and a kept state ("as it is") stand behind. */
export const AS = words([AS_WORD]);
const IS = 'is';
/** The states a kept object stays in: "intact", "as it is", "as is". */
const UNCHANGED_STATE = words(['unchanged', 'intact', `${AS_WORD} ${IT} ${IS}`, `${AS_WORD} ${IS}`]);
/** The states only a left object stays in, beside those: "leave the low end alone". */
const LEFT_ONLY_STATE = words(['alone', 'untouched']);
/** Every state a left or kept object stays in: "leave the low end alone", "keep the low end intact". */
export const LEFT_STATE = String.raw`(?:${LEFT_ONLY_STATE}|${UNCHANGED_STATE})`;
/** "the same", which a held noun stays and a level is kept at: "keep the Keys at the same level". */
export const THE_SAME = String.raw`${THE}\s+same`;
/** The states a kept measured noun stays in: "keep the level the same", "where it is". */
export const HELD_STATE = String.raw`(?:${THE_SAME}|${words([`where ${IT} ${IS}`])}|${UNCHANGED_STATE})`;

/**
 * What joins a contraction's two halves, each listed contraction written to the builder as two words
 * ("don t"): an apostrophe, typed, typeset or left out, so "don't", "don’t" and "dont" are one word. The
 * one contraction no list names is `NEGATED_CONTRACTION`, any word ending in "n't".
 */
const CONTRACTION = `${APOSTROPHE}?`;
/**
 * The adverbs a negation or modal may carry before what it governs, which change nothing it governs:
 * "don't really need to", "should really never get wider", "never ever get wider".
 */
export const STRESSING_ADVERB = words([
    'really',
    'even',
    'ever',
    'actually',
    'absolutely',
    'also',
    'definitely',
    'certainly',
    'truly',
]);
/**
 * Any number of stressing adverbs after a negation, modal or wish, each set off by commas or not: "never
 * really", "should absolutely", "to ever", "never, ever", "should, absolutely, never".
 */
export const STRESSED = String.raw`(?:\s*,?\s+${STRESSING_ADVERB}(?:\s*,)?)*`;
/** The stressing adverbs a first part's object keeps before its negation: "the drums really" (it follows `STRESSING_ADVERB`, which it reads). */
export const TRAILING_STRESSED = new RegExp(String.raw`(?:\s+${STRESSING_ADVERB})+$`, 'iu');
const WITHOUT = 'without';
const NOT = 'not';
const NEVER = 'never';
/** "do not" and "don't", the negation of a plain verb, which a stressing adverb may follow. */
const DO_NOT = String.raw`(?:${words([`do ${NOT}`])}|${words(['don t'], CONTRACTION)})`;
export const NEGATION = String.raw`(?:${words([NEVER, WITHOUT])}|${DO_NOT})${STRESSED}`;
/** "without" alone, which may name the subject of the move it rules out: "without the mix getting louder". */
export const WITHOUT_WORD = words([WITHOUT]);
/** "would not", which a wish is refused through as "do not" refuses one: "I wouldn't want the drums louder". */
export const WOULD_NOT = String.raw`(?:${words([`would ${NOT}`])}|${words(['wouldn t'], CONTRACTION)})${STRESSED}`;
const CAN = 'can';
const WILL = 'will';
const MODAL_WORDS = ['must', 'should', 'may', CAN, WILL];
const MODAL = words(MODAL_WORDS);
/**
 * A negation no modal stands before, which opens a clause of its own ("never get wider"). The "never" of
 * "the drums should never get wider" and "the drums should really never get wider" is the modal's, and
 * the modal clause reads its subject.
 */
export const OPENING_NEGATION = String.raw`(?<!\b${MODAL}${STRESSED}\s+)${NEGATION}`;
/** The negations a wish is refused through: "I don't want it louder", "I wouldn't want it louder". */
export const WANT_NEGATION = String.raw`(?:${OPENING_NEGATION}|${WOULD_NOT})`;
/**
 * A modal with "never" after it, stressed or not, which states a bound as "must not" does: "the drums
 * should never get wider", "should really never get wider", "should never ever get wider".
 */
const MODAL_NEVER = String.raw`${MODAL}${STRESSED}\s+${words([NEVER])}`;
/**
 * A subject's own "never", which states a bound on that subject ("the drums never get wider", "never
 * really get wider"), unless a describing verb follows it: "the vocal never sounds louder" describes the
 * vocal as it is.
 */
const SUBJECT_NEVER = String.raw`${words([NEVER])}${STRESSED}(?!\s+${DESCRIBING_VERB}${WORD_END})`;
/** The modals that forbid: what they negate is a request ("shouldn't", "must not", "won't"). */
const FORBIDDING_WORDS = MODAL_WORDS.filter((modal) => modal !== CAN);
const FORBIDDING_MODAL = words(FORBIDDING_WORDS);
/** Each forbidding modal's contracted negation, and those dropping a letter of their modal: "mustn't", "won't". */
const MODAL_CONTRACTION = words([...FORBIDDING_WORDS.map((modal) => `${modal}n t`), 'won t'], CONTRACTION);
/** "doesn't get louder" asks for a bound; "doesn't sound brighter" describes the sound as it is. */
export const DOES_NOT = String.raw`(?:${words([`does ${NOT}`])}|${words(['doesn t'], CONTRACTION)})`;
const DOES_NEGATION = String.raw`${DOES_NOT}(?!\s+${LINKING_VERB}\b)`;
/**
 * The head of a purpose clause, after "so" or "so that": there "doesn't sound louder" asks for a bound
 * ("add some warmth so it doesn't sound louder") rather than describing the sound as it is.
 */
export const PURPOSE_HEAD = String.raw`(?=\S)(?<=\b${SO}\s+(?:${THAT}\s+)?)(?!${THAT}\s)`;
/**
 * Each modal followed by "not", and "cannot", the one modal written as one word with it: "must not", "cannot".
 */
const FORBIDDING_NOT = String.raw`${FORBIDDING_MODAL}${STRESSED}\s+${words([NOT])}`;
/**
 * An ability's negation, which forbids as a modal does ("the mix can't get louder") unless a degree of
 * "any" follows it: "I can't make it any louder", "the master can't get any louder" say the limit the
 * musician hit, so they state no bound.
 */
const ABILITY_WORD = String.raw`(?:${words([`${CAN} ${NOT}`, `${CAN}${NOT}`])}|${words([`${CAN} t`], CONTRACTION)})`;
/** The join between two moves of one list, with the "any" or stressing adverbs a member may carry: "or really", ", any". */
export const MOVE_JOIN = String.raw`${LIST_JOIN}(?:${ANY}\s+)?(?:${STRESSING_ADVERB}\s+)*`;
/** A move of a list, measured or not. */
export const LISTED_MOVE = String.raw`(?:${DIRECTION}|${UNMEASURED_COMPARATIVE})`;
/**
 * The listed moves an ability's "any" may follow: measured moves, then the first unmeasured one, then any
 * moves after it. A list of measured moves only ("can't get louder, any wider") is no run, so its "any"
 * is not the limit the musician hit and the bound stands. The unmeasured comparative excludes every
 * direction, so each listed move has one reading and the run backtracks only over its own length.
 */
const ABILITY_LISTED_RUN = String.raw`(?:${DIRECTION}${MOVE_JOIN})*${UNMEASURED_COMPARATIVE}${MOVE_JOIN}(?:${LISTED_MOVE}${MOVE_JOIN})*`;
/**
 * The words between an ability word and the "any" it states a limit through: up to three words that are
 * no "any" themselves, then a run of listed moves holding an unmeasured one, so the "any" may follow it
 * ("can't ever get punchier or any louder"), while the first "any" stands as it does in "can't get any
 * punchier or any louder".
 */
const ABILITY_LEAD_TO_ANY = String.raw`(?:(?!${ANY}${WORD_END})\p{L}+\s+){0,3}?(?:${ABILITY_LISTED_RUN})?${ANY}`;
/**
 * An ability's negation, unless a measured move after "any" follows it, within three words or after any
 * listed move: that says the limit the musician hit. Before an unmeasured move the negation stands and its
 * clause is read as any other.
 */
const ABILITY_NEGATION = String.raw`${ABILITY_WORD}(?!\s+${ABILITY_LEAD_TO_ANY}\s+${DIRECTION})`;
/**
 * The negations a person subject asks through: "you shouldn't make it louder", "you must not". Never "will",
 * which a person's "you won't make it louder" states as a prediction, not a request.
 */
const ASKING_WORDS = FORBIDDING_WORDS.filter((modal) => modal !== WILL);
const ASKING_NEGATION = String.raw`(?:${words(ASKING_WORDS)}${STRESSED}\s+${words([NOT])}|${words(
    ASKING_WORDS.map((modal) => `${modal}n t`),
    CONTRACTION
)}|${words(ASKING_WORDS)}${STRESSED}\s+${words([NEVER])})${STRESSED}`;
/** A modal that forbids, with its negation, which a subject states a bound through: "the mix mustn't get wider". */
export const FORBIDDING_NEGATION = String.raw`(?:${FORBIDDING_NOT}${STRESSED}|${MODAL_CONTRACTION}${STRESSED}|${MODAL_NEVER}${STRESSED})`;
/**
 * A modal verb's own negation, stressed or not: "shouldn't be", "mustn't get", "can't be", "won't get",
 * "cannot be", "should never get", "shouldn't really get", "should really not get".
 */
export const MODAL_VERB_NEGATION = String.raw`(?:${FORBIDDING_NEGATION}|${ABILITY_NEGATION}${STRESSED})`;
/**
 * A modal negation states a clause, and so do "doesn't get" and a subject's "never"; a plain copula
 * negation ("isn't", "aren't", "wasn't") describes the sound as it is, so it is none.
 */
export const MODAL_NEGATION = String.raw`(?:${MODAL_VERB_NEGATION}|${DOES_NEGATION}|${SUBJECT_NEVER})`;
/**
 * The ability's negation as it read before #7950, kept for the modal and purpose openings: any "any" within
 * three words of the ability word before a measured move says the limit the musician hit. The wider reading
 * the other patterns use, which lets "any" follow a list holding an unmeasured move, stays with "make sure".
 * Retiring the twins is #8684.
 */
const MAIN_ABILITY_NEGATION = String.raw`${ABILITY_WORD}(?!\s+(?:\p{L}+\s+){0,3}?${ANY}\s+${DIRECTION})`;
/** The modal negation as it read before #7950, kept for the modal and purpose openings: `MODAL_NEGATION` with that ability negation. */
export const MAIN_MODAL_NEGATION = String.raw`(?:${FORBIDDING_NEGATION}|${MAIN_ABILITY_NEGATION}${STRESSED}|${DOES_NEGATION}|${SUBJECT_NEVER})`;
/** A copula's own negation, which describes the sound as it is: "the vocal isn't louder". */
const COPULA_NEGATION = String.raw`(?:${words([`${IS} ${NOT}`, `are ${NOT}`])}|${words(['isn t', 'aren t'], CONTRACTION)})${STRESSED}`;
/**
 * The words that make what follows a request: after "make sure" or "ensure" a copula negation asks for
 * a bound ("make sure the vocal isn't any louder") rather than describing the sound.
 */
export const ASSURING_LEAD = String.raw`${words(['make sure', 'making sure', 'ensure', 'ensuring', 'be sure'])}(?:\s+${words([THAT])})?`;
/**
 * The negations an assured clause states its bound through: "isn't", "doesn't get", "won't get", and a
 * plural subject's "don't get" ("make sure the drums don't get louder").
 */
export const ASSURED_NEGATION = String.raw`(?:${COPULA_NEGATION}|${DOES_NOT}${STRESSED}|${DO_NOT}${STRESSED}|${MODAL_NEGATION})`;
/**
 * The negations a later object restates after "make sure" with a clause of the wider reading: a copula's,
 * "doesn't" and "don't" ("make sure the vocal doesn't get louder and the drums don't get punchier").
 */
export const RESTATED_NEGATION = String.raw`(?:${COPULA_NEGATION}|${DOES_NOT}${STRESSED}|${DO_NOT}${STRESSED})`;
/**
 * The modal, ability and "never" negations a later object restates after "make sure", as they read before
 * #7950: a restated modal reads as the modal opening does ("make sure the drums doesn't get wider and the
 * vocal mustn't get louder"). Retiring the twins is #8684.
 */
export const MAIN_RESTATED_MODAL_NEGATION = String.raw`(?:${FORBIDDING_NEGATION}|${MAIN_ABILITY_NEGATION}${STRESSED}|${SUBJECT_NEVER})`;
const NO_WORD = 'no';
const BARE_NEGATION = words([NO_WORD, NOT]);
/** "no" alone, before what it negates: "no louder", "no changes to the low end". */
export const NO = words([NO_WORD]);
/**
 * Any negated contraction ("isn't", "wouldn't"): an open-ended form the builder, which lists closed
 * words, cannot state, so it is written here once. Its apostrophe is required, since left out it would
 * read every word ending in "nt" ("want", "event") as a negation.
 */
const NEGATED_CONTRACTION = String.raw`\p{L}+n${APOSTROPHE}t`;
/**
 * Any negation word, with no look-ahead past it: a member of an object repeats its word test for each
 * word it may hold, so a test carrying a direction list would multiply that list into every object. A word
 * an ability's negation opens is no object word whatever follows it.
 */
const NEGATION_WORD = String.raw`(?:${words([NEVER, WITHOUT])}|${DO_NOT}|${MODAL_CONTRACTION}|${ABILITY_WORD}|${DOES_NOT}|${BARE_NEGATION}|${NEGATED_CONTRACTION})`;
/** A character of the same clause short of its boundary words. */
export const IN_CLAUSE_CHARACTER = String.raw`(?:(?!\b${ANY_BOUNDARY_WORD}\b)${SAME_CLAUSE_CHARACTER})`;

const HAVE_WORDS = ['has', 'have'];
const NEED_WORDS = ['needs', 'need'];
const WANT_WORDS = ['wants', 'want'];
const AUXILIARY_WORDS = [IS, 'are', 'was', 'were', 'been', ...HAVE_WORDS, 'had', 'do', 'does', 'did'];
const PREDICATE_VERB_WORDS = [...NEED_WORDS, ...WANT_WORDS, 'gets', 'got'];
const FROM_WORD = 'from';
const TO_WORD = 'to';
const COMPLEMENT_WORDS = [TO_WORD, FROM_WORD];
/** "to" alone, which "no changes" names what it protects after: "no changes to the low end". */
export const TO = words([TO_WORD]);
/** "from" alone, which a keep, stop or prevent names its move after: "keep the mix from getting louder". */
export const FROM = words([FROM_WORD]);
/** The verbs a negation permits a later verb through: "don't have to", "don't want to", "don't bother keeping". */
const PERMISSION_VERB = words([
    ...HAVE_WORDS,
    ...NEED_WORDS,
    ...WANT_WORDS,
    'bother',
    'try',
    'worry about',
    'care about',
]);
/** "feel", which leads a permission verb as a negation's own verb: "don't feel you need to …". */
const FEEL = words(['feel']);
/**
 * The people a permission or a wish may name: "I don't need you to keep …", "I don't want you to make …",
 * "I don't want them to make …".
 */
export const PERMITTED_PERSON = words(['you', 'them', 'everyone', 'anyone', 'someone', 'anybody', 'somebody']);
/** The negations naming nobody, which a permission verb follows: "nobody needs to keep …". */
const NOBODY = words(['nobody', 'no one']);
/**
 * "no longer", which ends what was asked for as a negation does, before a permission verb or not: "no
 * longer keep …", "you no longer need to keep …".
 */
const NO_LONGER = words(['no longer']);
/** A permission a negation leads to the permitted verb through: "feel you need to", "bother to", "have to". */
const PERMISSION_LEAD = String.raw`(?:${FEEL}\s+(?:${PERMITTED_PERSON}\s+)?)?${PERMISSION_VERB}(?:\s+${PERMITTED_PERSON})?(?:\s+${TO})?`;
/**
 * The words releasing a keep, stop or prevent the request gives up rather than asks for: "stop keeping
 * …", "forget about keeping …", "no more keeping …", "I'm done keeping …", "instead of keeping …",
 * "remove the constraint keeping …", "stop preventing …".
 */
const RELEASE_LEAD = words([
    'stop',
    'quit',
    'cease',
    'skip',
    'forget',
    'forget about',
    'disregard',
    'cancel',
    'undo',
    'give up',
    'give up on',
    'no more',
    'done',
    'done with',
    'finished',
    'no point',
    'no point in',
    'no need for',
    'instead of',
    'rather than',
    'remove the constraint',
    'remove the rule',
    'drop the constraint',
    'drop the rule',
    'lift the constraint',
    'lift the rule',
    'scrap the constraint',
    'scrap the rule',
    'end the constraint',
    'end the rule',
    'delete the constraint',
    'delete the rule',
    'get rid of the constraint',
    'get rid of the rule',
]);
/**
 * A negation or permission governing the verb right after it: "don't", "you don't have to", "nobody needs
 * to". The negations that already end in their stressing adverbs are listed apart from those that take
 * them here, so a run of one adverb is read by exactly one of two adjacent repeats and never split
 * between them. An ability's negation governs whatever follows it: its "any louder" exemption belongs to the
 * bound it states, and carrying that direction list here would repeat it in every release and permission
 * look-behind built from this.
 */
const GOVERNING_NEGATION = String.raw`\b(?:${NEGATION}|${FORBIDDING_NEGATION}|${ABILITY_WORD}${STRESSED}|${SUBJECT_NEVER}|(?:${DOES_NEGATION}|${BARE_NEGATION}|${NEGATED_CONTRACTION}|${NOBODY}|${NO_LONGER})${STRESSED})(?:\s+${PERMISSION_LEAD})?\s+`;
/** A verb's gerund, the "-ing" form a release or a continued move goes through: "keeping", "making". */
const GERUND = String.raw`\p{L}+ing${WORD_END}`;
/** A release lead no negation or permission governs: "stop", never the "stop" of "don't stop". */
const UNREFUSED_RELEASE = String.raw`(?<!${GOVERNING_NEGATION})\b${RELEASE_LEAD}`;
/**
 * A verb a release leads to as its gerund ("stop keeping …", "done preventing …"). The release gives up
 * only a verb it governs, so a bare verb after it ("I'm done keep the vocal bright") opens a clause of
 * its own. This is a lookahead holding a lookbehind: the verb ahead is a gerund and the release stands
 * right before it.
 */
export const RELEASED_GERUND = String.raw`(?=\S)(?<=${UNREFUSED_RELEASE}\s+)${GERUND}`;
/**
 * A governing negation no release gives up, directly or through an intent: a release before the
 * negation gives up the "not" it leads to, so "stop trying to not keep the vocal bright" keeps it.
 */
const UNRELEASED_NEGATION = String.raw`(?<!${UNREFUSED_RELEASE}(?:\s+${RELEASED_INTENT})?\s+)${GOVERNING_NEGATION}`;
/**
 * Not where a negation governs the verb that follows: directly before it ("don't keep …", "don't stop
 * …") or through a permission ("you don't have to keep …", "there's no need to prevent …", "I don't
 * want to keep …", "don't bother keeping …", "don't worry about keeping …", "nobody needs to keep …",
 * "you no longer need to keep …"), past any adverb ("you don't really need to stop …"), and not where
 * a release gives the verb up, leading to it as its gerund ("stop keeping …", "forget about preventing
 * …") or through an intent ("stop trying to keep …", "stop caring about keeping …"). Either permits what a
 * keep, stop, prevent or leave names, so neither a reader nor the net reads a protection there. A
 * negation or permission governing the release refuses it, so the keep stands as it would alone
 * ("don't stop keeping …", "you don't have to stop keeping …"), and a release governing the negation
 * gives it up ("stop trying to not keep …"). A negation governing an earlier verb
 * ("without changing the tempo keep the vocal bright") permits nothing. Every use precedes a verb, so the
 * word boundary keeps its whitespace-consuming lookbehinds from being retried inside a whitespace run.
 * No negation or release crosses a clause mark except a negation through comma-set stressing adverbs,
 * whose punctuation the full guard reads instead of the cheap choice. A whitespace-only prefix can hold
 * neither, including a segment sliced after a clause mark. The enclosing lookahead keeps a later pattern
 * failure from backtracking into either cheap choice.
 */
export const NOT_PERMITTED = String.raw`\b(?=(?:(?<=${CLAUSE_PUNCTUATION}\s+)(?<!\b${STRESSING_ADVERB}\s*,\s+)|(?<=^\s+)|(?<!${UNRELEASED_NEGATION})(?!${RELEASED_GERUND})(?<!${UNREFUSED_RELEASE}\s+${RELEASED_INTENT}\s+)))`;
/**
 * The one leading words a move clause names its move through: "sound louder", "getting any wider",
 * "going brighter". The verb is never part of the object, so "sound louder" is a louder clause.
 */
export const DIRECTION_LEAD = String.raw`(?:${MOVE_LEAD_VERB}\s+)?(?:${ANY}\s+)?`;
const PLAIN_PREDICATE_WORD = words([...AUXILIARY_WORDS, ...PREDICATE_VERB_WORDS, ...COMPLEMENT_WORDS]);
/**
 * The words opening a predicate or its complement, which an object member never holds, so "the vocal
 * needs to be brighter" names "the vocal" and the words after it are a clause of its own.
 */
export const PREDICATE_WORD = String.raw`(?:${MODAL}|${LINKING_VERB}|${PLAIN_PREDICATE_WORD})`;
/**
 * A bare "not" refusing what follows it, which no auxiliary or modal stands before: "just not any
 * louder". After one ("is not louder") it negates that verb, and a copula negation describes the sound.
 */
export const REFUSING_NOT = String.raw`(?<!\b(?:${words(AUXILIARY_WORDS)}|${MODAL})\s+)${words([NOT])}`;
/**
 * The words opening a subordinate clause or a means: what follows one is the request's own move or
 * condition ("prevent clipping when I make the vocal louder", "stop it getting lost by making it
 * louder"), never what an earlier protection governs.
 */
export const SUBORDINATOR = words([
    'by',
    'when',
    'whenever',
    'if',
    SO,
    `${SO} ${THAT}`,
    TO_WORD,
    'because',
    AS_WORD,
    WHILE,
    'until',
    'before',
    'after',
    WITHOUT,
]);
/** The subject pronouns read as opening a clause of their own, whatever verb follows: "I make it louder". */
export const CLAUSE_SUBJECT = words(['i', 'you', 'we', 'they', 'he', 'she']);
/** "make sure not to", which asks that the verb after it not be done: "make sure not to make it louder". */
export const ASSURING_NOT_TO = String.raw`${ASSURING_LEAD}\s+${words([NOT])}\s+${TO}`;
/**
 * What a request negates a move it asks for through, beside a negation that opens its clause: a person
 * subject's forbidding modal ("you should really not make it louder") and "make sure not to".
 */
export const REQUESTED_NEGATION = String.raw`(?:${CLAUSE_SUBJECT}\s+${ASKING_NEGATION}|${ASSURING_NOT_TO})`;

const NON_OBJECT_WORD = String.raw`(?:${ANY_BOUNDARY_WORD}|${COMPARATIVE_WORDS}|${PREDICATE_WORD}|${NEGATION_WORD})`;
/**
 * A word an object member may hold: never a boundary, a direction, a negation or a predicate word, so a
 * member never runs into the next clause ("The vocal is louder and the drums must not …").
 */
function objectWord(excluded: string): string {
    return String.raw`(?!(?:${NON_OBJECT_WORD}|${excluded})${WHOLE_WORD_END}|${CLAUSE_SEPARATOR})${WORD_CHARACTER}+`;
}
/** What matches no word, for an object member that excludes nothing beyond what every member excludes. */
const MATCHES_NOTHING = '(?!)';
/** A masked track name, a role or mix word, a pronoun, or a determiner and a short noun phrase. */
function objectMember(word: string): string {
    return String.raw`(?:${DETERMINER}(?:\s+${word}){1,3}?|${MASK_GLYPH}+|(?:${SCOPE_WORD}|${MIX_PRONOUN}|${PLURAL_PRONOUN})\b)`;
}
export const OBJECT_MEMBER = objectMember(objectWord(MATCHES_NOTHING));
/** An object list's members join as directions do, by a comma, "and" or "or", or by an ampersand. */
const MEMBER_JOIN = String.raw`(?:${LIST_JOIN}|\s*${AMPERSAND}\s*)`;
/**
 * A list of objects. A conjunction continues it only before another member, so "the vocal and the
 * drums" is one list while "the vocal and brighten the drums" ends at "and"; "or" lists as "and" does,
 * since a clause naming either member holds both ("don't raise the level of the vocal or the drums").
 */
function objectMembers(member: string): string {
    return String.raw`${member}(?:${MEMBER_JOIN}${member})*`;
}
export const OBJECT_MEMBERS = objectMembers(OBJECT_MEMBER);
export const OBJECT_LIST = String.raw`(?<object>${OBJECT_MEMBERS})`;
/**
 * The negations that follow a subject and state a clause of its own: a modal negation, either reading of
 * an ability's ("mustn't", "can't"), "doesn't" or "don't", and a subject's "never".
 */
const SUBJECT_NEGATION = String.raw`(?:${FORBIDDING_NEGATION}|${ABILITY_WORD}|${DOES_NOT}|${DO_NOT}|${SUBJECT_NEVER})`;
/**
 * The members of a subject list, joined by a word or an ampersand and never by a comma: a comma ends the
 * member before it ("nor the bass, and the drums mustn't get louder" shares the bass), so only a list the
 * words alone join is one subject.
 */
const SUBJECT_MEMBERS = String.raw`${OBJECT_MEMBER}(?:(?:\s+${LIST_JOINER}\s+|\s*${AMPERSAND}\s*)${OBJECT_MEMBER})*`;
/**
 * Not before an object list that a negation follows ("the vocal and the bass mustn't get louder"). That
 * list is the subject of a clause of its own, so no list or continuation before it takes it as a member, except the object that "nor" or "plus" shares a move with
 * (`NOT_A_SUBJECT_UNLESS_SHARED`). One lookahead reads the list once, as the list itself is read where it is taken.
 */
export const NOT_A_SUBJECT = String.raw`(?!${SUBJECT_MEMBERS}\s+${SUBJECT_NEGATION})`;
/**
 * `NOT_A_SUBJECT`, except right after "nor" or "plus". Those two join an object that takes the move before
 * it ("the vocal mustn't get louder, nor the bass"), and the clause that goes on after that object is its
 * own ("nor the bass and the drums mustn't get harsher" shares the bass), so the list the negation follows
 * is never read as the object's members. "and", "or" and "&" keep the guard. One bounded lookbehind on the
 * joiner and the one lookahead, so no part of the text is read more than once.
 */
export const NOT_A_SUBJECT_UNLESS_SHARED = String.raw`(?:(?<=\b${words([NOR, PLUS])}\s+)|${NOT_A_SUBJECT})`;
/**
 * An aside naming nothing but an object, closed or not, which a clause before it never holds as its own
 * object: "don't touch the low end (vocal)", "don't make it louder (the vocal)".
 */
export const OBJECT_ONLY_ASIDE = String.raw`${OPENING_BRACKET}\s*${OBJECT_MEMBERS}\s*(?:[${CLOSING_BRACKET_MARKS}]|${CLAUSE_END})`;
/** The words opening an exception to what a protection names: "except the vocal", "apart from the drums". */
const EXCEPTION_LEAD = words([
    'except',
    'except for',
    'excepting',
    'excluding',
    'not including',
    'apart from',
    'aside from',
    'other than',
    'besides',
    'save for',
    'barring',
    'with the exception of',
]);
/**
 * The verbs and prepositions that leave an object out of a protection after it, which opens no exception
 * before one: "skip the vocal" ahead of a protection is the request's own instruction.
 */
const OMITTING_LEAD = words([
    'ignore',
    'ignoring',
    'skip',
    'skipping',
    'bar',
    'sans',
    'minus',
    'leave out',
    'leaving out',
]);
/**
 * "unless", which opens a condition rather than an exception: one naming an object excepts it ("unless
 * the vocal gets louder"), one naming none states when the protection holds ("unless I say otherwise").
 */
const CONDITION_LEAD = words(['unless']);
/** The words a permission an exception grants opens with: "the vocal may rise", "but the vocal can". */
const PERMISSION_MODAL = words([
    'may',
    CAN,
    'could',
    'might',
    `${IS} allowed to`,
    'are allowed to',
    `${IS} free to`,
    'are free to',
]);
/** The states an excepted object is left in: "the vocal aside", "vocal excepted". */
const EXCEPTED_STATE = words([
    'aside',
    'excepted',
    'excluded',
    'exempt',
    'exempted',
    'apart',
    'left out',
    'not included',
    'not counted',
    'fine',
    'ok',
    'okay',
    'free',
    'a pass',
]);
/** What an excepted object's state may follow, as a predicate: "the vocal is exempt", "the vocal gets a pass". */
const EXCEPTED_LINK = String.raw`(?:${words([IS, 'are', 'get', 'gets', 'stays', 'stay', 'remains', 'remain'])}\s+)?`;
/** The predicates that count an object out: "the vocal does not count", "the vocal doesn't count". */
const EXCEPTED_PREDICATE = String.raw`(?:${words([`does ${NOT} count`])}|${words(['doesn t count'], CONTRACTION)})`;
/**
 * Whether an object is left out: its state ("vocal excepted", "the vocal is exempt") or a predicate that
 * counts it out, and whether the clause ends there.
 */
const EXCEPTED_AFTER_OBJECT = String.raw`(?:${EXCEPTED_LINK}${EXCEPTED_STATE}|${EXCEPTED_PREDICATE})${CLAUSE_END}`;
/**
 * The prepositions an exception excepts a stretch of time or place by rather than an object: "except in
 * the chorus", "apart from during the bridge", "but not before the drop".
 */
const EXCEPTION_PREPOSITION = words(['in', ON_WORD, 'at', 'during', 'before', 'after', 'for', 'when']);
/**
 * Where an excepted object ends: before a predicate it takes ("except the drums can be louder", "unless
 * the vocal gets louder"), a stretch it is excepted in ("except the vocal in the chorus"), or the end of
 * the clause, so the object is read whole ("except the lead vocal").
 */
const EXCEPTED_OBJECT_END = String.raw`(?=\s+(?:${PREDICATE_WORD}|${BECOMING_VERB}s?|${EXCEPTION_PREPOSITION})${WORD_END}|${CLAUSE_END})`;
/** "only", which narrows the object an exception permits: "drums only may change", "only the drums can". */
const ONLY = words(['only', 'just', 'solely']);
/**
 * A time or place the protection is limited to rather than an object it excepts: "only in the chorus",
 * "just during the bridge".
 */
const LIMITING_STRETCH = String.raw`${ONLY}\s+${EXCEPTION_PREPOSITION}${WORD_END}`;
/**
 * What an exception word, a condition or a refusal excepts, its object captured under the group named:
 * a stretch of time or place ("in the chorus") or an object, "only" before it ("only the drums").
 */
const LISTED_GROUP = 'listed';
const CONDITIONED_GROUP = 'conditioned';
const REFUSED_GROUP = 'refused';
const PERMITTED_GROUP = 'permitted';
const EXCEPTED_GROUP = 'excepted';
const OMITTED_GROUP = 'omitted';
/** The group a "but" captures the track or role it carves out under. */
export const SPARED_GROUP = 'spared';
/** The groups an exception's object is captured under, one per form of `EXCEPTION_AFTER` and `SPARING_EXCEPTION`. */
export const EXCEPTED_OBJECT_GROUPS = [
    LISTED_GROUP,
    CONDITIONED_GROUP,
    REFUSED_GROUP,
    PERMITTED_GROUP,
    EXCEPTED_GROUP,
    OMITTED_GROUP,
    SPARED_GROUP,
];
function exceptedPart(group: string, objectEnd: string = EXCEPTED_OBJECT_END): string {
    return String.raw`(?:${EXCEPTION_PREPOSITION}${WORD_END}|(?:${ONLY}\s+)?(?<${group}>${OBJECT_MEMBERS})${objectEnd})`;
}
/**
 * Where an object a "but" carves out ends: a stretch it is carved out in, the state the clause keeps it
 * in ("keep the width of everything but the guitar the same") or the end of the clause, never a
 * predicate, which makes it the subject of a clause of its own ("keep everything bright but the vocal
 * is too loud").
 */
const SPARED_OBJECT_END = String.raw`(?=\s+(?:${EXCEPTION_PREPOSITION}|${HELD_STATE}|${LEFT_STATE})${WORD_END}|${CLAUSE_END})`;
/**
 * The marks an exception after a protection may stand behind: a comma, a colon, a separator or a bracket.
 * Their trailing whitespace ends at the next word rather than backtracking through every suffix of a
 * long run when no exception follows.
 */
const EXCEPTION_MARK = String.raw`(?:\s*[,;:${OPENING_BRACKET_MARKS}]|\s*${CLAUSE_SEPARATOR})?\s*(?=\S)`;
/**
 * The rest of an exception's clause, short of a word that ends a clause ("and keep the vocal bright"),
 * so an exception never runs into the next clause.
 */
const EXCEPTION_TAIL = String.raw`(?:(?!\b${CLAUSE_BOUNDARY_WORD}\b)${SAME_CLAUSE_CHARACTER})*`;
/** An object a permission names, "only" before or after it: "only the drums", "drums only". */
const PERMITTED_OBJECT = String.raw`(?:${ONLY}\s+)?(?<${PERMITTED_GROUP}>${OBJECT_MEMBERS})(?:\s+${ONLY})?`;
/**
 * An exception right after a protection, to the end of its clause and any closing bracket: an exception
 * word before an object ("(except the vocal)", ", excluding the drums"), a stretch of time or place
 * ("except in the chorus") or anything else ("except harsh"); a condition naming an object or a stretch
 * ("unless the vocal gets louder"); an object or a stretch refused ("(not the vocal)", "but not in the
 * chorus"); a permission on an object ("(the vocal may rise)", "(but the vocal can)", "(drums only may
 * change)"); or an object left out ("— the vocal aside", ", vocal excepted"). The object is captured as
 * `listed`, `conditioned`, `refused`, `permitted` or `excepted`, so a reader can tell an exception of
 * part of the clause's scope from a statement about another scope ("keep the vocal bright, except the
 * drums can be louder"). A refused quality ("but not harsh", "but not too bright") and a condition naming
 * no object ("unless I say otherwise") match no exception.
 */
export const EXCEPTION_AFTER = String.raw`${EXCEPTION_MARK}(?:(?:${EXCEPTION_LEAD}|${OMITTING_LEAD})(?:\s+${exceptedPart(LISTED_GROUP)}|${WORD_END})|${CONDITION_LEAD}\s+${exceptedPart(CONDITIONED_GROUP)}|(?:${words([BUT])}\s+)?${words([NOT])}\s+${exceptedPart(REFUSED_GROUP)}|(?:${words([BUT])}\s+)?${PERMITTED_OBJECT}\s+${PERMISSION_MODAL}${WORD_END}|${LIMITING_STRETCH}|${LEAVE_VERB}\s+(?<${OMITTED_GROUP}>${OBJECT_MEMBERS})\s+${words(['out'])}${WORD_END}|(?<${EXCEPTED_GROUP}>${OBJECT_MEMBERS})\s+${EXCEPTED_AFTER_OBJECT})${EXCEPTION_TAIL}[${CLOSING_BRACKET_MARKS}]?`;
/**
 * A "but" carving an object out of the clause right before it: "don't make anything wider but the
 * vocal", "don't make the mix wider but the vocal". The object is captured as `spared`, and a reader
 * reads the "but" as an exception only where that object names a track or role, so "keep the mix wide
 * but warm" carves nothing out.
 */
export const SPARING_EXCEPTION = String.raw`${EXCEPTION_MARK}${words([BUT])}\s+${exceptedPart(SPARED_GROUP, SPARED_OBJECT_END)}${EXCEPTION_TAIL}[${CLOSING_BRACKET_MARKS}]?`;
/** The marks setting an exception off from its clause, which its quotation leaves out: ", except the vocal" quotes "except the vocal". */
export const EXCEPTION_EDGE_MARKS = new RegExp(
    String.raw`^(?:\s*[,;:${BRACKET_MARKS}]|\s*${CLAUSE_SEPARATOR})+|(?:[,;:${BRACKET_MARKS}]|${CLAUSE_SEPARATOR})+\s*$`,
    'gu'
);
/**
 * An exception or condition opening the clause right before a protection, its object captured as after
 * one: "except for the vocal, keep the mix …", "except in the chorus, keep the vocal bright".
 */
export const EXCEPTION_BEFORE = String.raw`\b(?:${EXCEPTION_LEAD}(?:\s+${exceptedPart(LISTED_GROUP)}|${WORD_END})|${CONDITION_LEAD}\s+${exceptedPart(CONDITIONED_GROUP)})${SAME_CLAUSE_CHARACTER}*(?:[,;:]|${CLAUSE_SEPARATOR})?\s*$`;
/** What separates the members of an object list, in the text and in the reading of its members. */
export const OBJECT_MEMBER_SEPARATOR = new RegExp(MEMBER_JOIN, 'u');
/** "than", which a comparison names its other scope after. */
const THAN = words(['than']);
/** A direction compared with another scope: "louder than the vocal", "quieter than the vocal". */
export const COMPARED_DIRECTION = String.raw`${DIRECTION}\s+${THAN}\b`;
/** Comparatives one clause applies to one object: "brighter and louder", "brighter, wider, or louder". */
export const DIRECTION_LIST = String.raw`(?<direction>${DIRECTION}(?:${LIST_JOIN}(?:${ANY}\s+)?${DIRECTION})*)`;

/** The verbs that open a clause of their own, which a continued move's object never holds. */
const CLAUSE_OPENING_VERB = String.raw`(?:${KEEP_VERBS}|${RELEASE_LEAD}|${STOPPING_WORD}|${AVOID_VERB})`;
/**
 * A wish and what it wishes for up to the verb or level it names: "want", "want the drums to", "want you
 * to". The object and "to" are the wish's own, so the move after them is what a refused wish governs ("I
 * don't want the drums to get louder in the chorus"); a wish for a keep, stop or leave is a permission and
 * goes on to none ("I don't want to keep the mix from getting wider").
 */
export const WANT_LEAD = String.raw`${WANTING_VERB}(?:\s+(?:${OBJECT_MEMBERS}|${PERMITTED_PERSON}))?(?:\s+${TO})?(?!\s+(?:${CLAUSE_OPENING_VERB}|${LEAVE_VERB})${WORD_END})`;
/**
 * An ampersand, spaced or not, before a verb opening a clause of its own, which joins that clause as
 * "and" does: "keep the vocal bright&stop making the mix wider". A whitespace run is read from its start
 * only, or from the ampersand itself, so a long run is scanned once rather than from every position in it.
 */
export const CLAUSE_JOINING_AMPERSAND = String.raw`(?:(?<!\s)\s*|(?<=\s))${AMPERSAND}\s*(?=${CLAUSE_OPENING_VERB}${WORD_END})`;
/**
 * A verb opening a clause of its own, whatever word joins it: "keep the mix wide", "um keep the mix
 * wide", "also stop making it wider". A protection's words end before one, as they do before a comma.
 */
export const CLAUSE_OPENING_AHEAD = String.raw`\s+(?:${FILLER_JOINER}\s+)?${CLAUSE_OPENING_VERB}${WORD_END}`;
/**
 * A means or a condition the request's own move follows: "by turning the drums down", "when I make it
 * louder". A subordinator before a gerund or a subject opens one; "by 3 dB" opens none, so a figure never
 * ends a protection's words.
 */
const SUBORDINATED_MOVE = String.raw`\s+${SUBORDINATOR}\s+(?:${GERUND}|${CLAUSE_SUBJECT}${WORD_END})`;
/**
 * An "or" that opens a consequence rather than a member: "or the mix will clip", "or it gets harsh". Its
 * subject takes a predicate, so it is a clause of its own, as after a comma.
 */
const CONSEQUENCE_AHEAD = String.raw`\s+${words([OR])}\s+${OBJECT_MEMBERS}\s+${PREDICATE_WORD}${WORD_END}`;
/** A clause end, or where the next opens with no means or consequence between: an ampersand or a verb of its own. */
export const CLAUSE_STOP = String.raw`(?:${CLAUSE_END}|(?=${CLAUSE_JOINING_AMPERSAND}|${CLAUSE_OPENING_AHEAD}))`;
/**
 * A clause end, or where the next clause opens: an ampersand ("keep the mix from getting wider&keep the
 * vocal bright"), a verb of its own, a means or condition, or an "or" consequence.
 */
export const JOINED_CLAUSE_END = String.raw`(?:${CLAUSE_END}|(?=${CLAUSE_JOINING_AMPERSAND}|${CLAUSE_OPENING_AHEAD}|${SUBORDINATED_MOVE}|${CONSEQUENCE_AHEAD}))`;
/**
 * Where a direction clause ends: `JOINED_CLAUSE_END` but for a means or condition. "brighter without
 * asking" describes what the request leaves open, so the clause is no bound ("by 3 dB" ends nothing either).
 */
export const DIRECTION_CLAUSE_STOP = String.raw`(?:${CLAUSE_END}|(?=${CLAUSE_JOINING_AMPERSAND}|${CLAUSE_OPENING_AHEAD}|${CONSEQUENCE_AHEAD}))`;
/**
 * A keep continuing a move rather than holding: "keep widening the mix", "keep on widening", "keep
 * making the drums wider", "keep the vocal getting brighter". It asks for more of the move through a
 * gerund, and never reaches past a separator into the next clause's move. Its object is the thing that
 * moves, so it holds no verb opening a clause of its own and no quality the keep holds (`heldTerm`):
 * "keep the vocal bright getting louder", "keep the vocal bright stop turning it down" and "keep the
 * vocal bright keep making it wider" keep a quality, and the gerund opens a clause of its own. A finite
 * verb after the keep's object ("keep the vocal bright make the drums louder") continues nothing.
 */
function continuedMove(heldTerm: string): string {
    const object = objectMembers(objectMember(objectWord(String.raw`(?:${CLAUSE_OPENING_VERB}|${heldTerm})`)));
    return String.raw`${SAME_CLAUSE_SPACE}(?:${ON}${SAME_CLAUSE_SPACE})?(?:${object}${SAME_CLAUSE_SPACE})?(?=${GERUND})(?:${NOUN_VERB_ING}|${CAUSING_VERB}\b${SAME_CLAUSE_CHARACTER}*?${DIRECTION})`;
}
/**
 * A keep-type verb that holds what follows, never one continuing a move or one a negation permits. The
 * kept-quality reader and the net pass the one pattern of terms it holds, so a keep naming one is
 * never read as a move.
 */
export function holdingKeep(heldTerm: string): string {
    return String.raw`${NOT_PERMITTED}${KEEP_VERBS}${WORD_END}(?!${continuedMove(heldTerm)})`;
}
