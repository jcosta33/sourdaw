import { CLAUSE_BOUNDARY, PHRASE_ENDERS } from './findNamedRoleFamilies';
import { LEVEL_NOUN_PREPOSITIONS } from './groundingStrategies/levelClauseWords';
import { normalizeAgentReferenceText } from './normalizeAgentReferenceText';
import { NEGATION_WORD } from './refinementRequestReading';
import { WHOLE_PROJECT_NOUNS, WHOLE_QUALIFIERS } from './wholeProjectWords';

const NOUNS: ReadonlySet<string> = new Set(WHOLE_PROJECT_NOUNS);
const QUALIFIERS: ReadonlySet<string> = new Set(WHOLE_QUALIFIERS);
/** Determiners that pick out one thing, so beside a remark about the mix they name something else to change. */
const DEFINITE_DETERMINERS = ['the', 'this', 'that', 'these', 'those', 'my', 'our', 'your'];
const DEFINITE: ReadonlySet<string> = new Set(DEFINITE_DETERMINERS);
const DETERMINERS: ReadonlySet<string> = new Set(['a', 'an', ...DEFINITE_DETERMINERS]);
/** Words that open a request ahead of its verb, in normalized words ("let's" reads "let s"). */
const OPENING =
    /^(?:(?:i want you to|i need you to|i d like you to|can you|could you|would you|will you|can we|could we|let s|please|kindly|just|also|now|then|and)(?: |$))*/u;
/** A wish that may stand in for the verb, as the whole lead: "I want the mix to be warmer". */
const WISHES: ReadonlySet<string> = new Set(['i want', 'i d like', 'i would like']);
const PARTICLES: ReadonlySet<string> = new Set(['up', 'down', 'out']);
const PRONOUNS: ReadonlySet<string> = new Set(['it', 'this', 'that', 'these', 'those', 'them']);
/** Verbs that ask about what they name and change nothing: "describe the project". */
const READING_VERBS: ReadonlySet<string> = new Set([
    ...['analyse', 'analyze', 'describe', 'explain', 'list', 'review', 'show', 'summarise', 'summarize'],
]);
/** Words that cannot be the verb of a change: a place, a comparison, a conjunction or a thing already named. */
const NOT_VERBS: ReadonlySet<string> = new Set([
    ...PRONOUNS,
    ...DETERMINERS,
    ...READING_VERBS,
    ...['about', 'above', 'across', 'after', 'against', 'along', 'among', 'around', 'as', 'at', 'before'],
    ...['behind', 'below', 'beneath', 'beside', 'between', 'by', 'during', 'for', 'from', 'in', 'inside'],
    ...['into', 'like', 'near', 'of', 'on', 'onto', 'outside', 'over', 'past', 'per', 'through', 'throughout'],
    ...['to', 'toward', 'towards', 'under', 'underneath', 'versus', 'via', 'vs', 'with', 'within', 'without'],
    ...['although', 'because', 'if', 'once', 'since', 'so', 'than', 'though', 'till', 'unless', 'until'],
    ...['when', 'whenever', 'where', 'wherever', 'whereas', 'whether', 'while', 'whilst'],
    ...['and', 'but', 'or', 'yet'],
]);
/** Verbs that make the phrase before them the subject of a remark: "the mix needs more warmth". */
const REMARK_VERBS: ReadonlySet<string> = new Set([
    ...['could', 'feels', 'gets', 'has', 'is', 'lacks', 'needs', 'seems', 'should', 'sounds'],
]);
/** The leads "the whole mix" stays the thing changed after, with the definite determiners each allows before it. */
const QUALIFIED_LEADS: ReadonlyMap<string, number> = new Map([
    ['to', 0],
    ['on', 0],
    ['of', 1],
]);
/** Words that, like an "-ier" comparative, leave the noun whole. Any other makes it part of another: "mix knob". */
const WORDS_AFTER_NOUN: ReadonlySet<string> = new Set([...PHRASE_ENDERS, 'feel', 'sound', 'together']);
/** Words that narrow "everything" to a place or a time, after it or opening a clause. */
const PLACE_WORDS: ReadonlySet<string> = new Set([
    ...['across', 'after', 'around', 'at', 'before', 'between', 'during', 'for', 'from', 'here', 'in', 'inside'],
    ...['into', 'near', 'on', 'over', 'there', 'through', 'throughout', 'till', 'under', 'until', 'when'],
    ...['while', 'within'],
]);
/** Words after "everything" that point it at the selection or open a relative clause: "everything I selected". */
const POINTING_WORDS: ReadonlySet<string> = new Set(['highlighted', 'i', 'selected', 'that', 'we', 'which', 'you']);

/** Where a whole-project phrase sits in its clause. */
type Phrase = { start: number; noun: number; qualified: boolean };
type Request = readonly (readonly string[])[];

function wordsAfterOpening(lead: readonly string[]): string[] {
    return lead
        .join(' ')
        .replace(OPENING, '')
        .split(' ')
        .filter((word) => word !== '');
}

/** Whether only an opening and a wish, or one verb with its particle, stand before the phrase. */
function isObject(lead: readonly string[]): boolean {
    const words = wordsAfterOpening(lead);
    if (WISHES.has(words.join(' '))) {
        return true;
    }
    const [verb, particle, ...others] = words;
    if (verb === undefined || NOT_VERBS.has(verb) || NEGATION_WORD.test(verb)) {
        return false;
    }
    return others.length === 0 && (particle === undefined || PARTICLES.has(particle));
}

/** "add warmth to the whole mix": the mix takes an ordinary object, so it is still what changes. */
function isWholeDestination(lead: readonly string[], qualified: boolean): boolean {
    const before = lead.slice(0, -1);
    const determiners = QUALIFIED_LEADS.get(lead.at(-1) ?? '');
    if (!qualified || before.length === 0 || determiners === undefined) {
        return false;
    }
    if (before.filter((word) => DEFINITE.has(word)).length > determiners) {
        return false;
    }
    // A place word before the lead puts the object somewhere: "the lead on top of the whole mix".
    const elsewhere = before.some((word) => PRONOUNS.has(word) || READING_VERBS.has(word) || PLACE_WORDS.has(word));
    return !elsewhere && !NEGATION_WORD.test(before.join(' '));
}

/** Whether the request opens with this remark and names no other thing to change after it. */
function isOpeningRemark(request: Request, clauseIndex: number, phrase: Phrase): boolean {
    const clause = request[clauseIndex] ?? [];
    if (clauseIndex > 0 || wordsAfterOpening(clause.slice(0, phrase.start)).length > 0) {
        return false;
    }
    const rest = clause.slice(phrase.noun + 1);
    return !rest.includes('but') && ![...rest, ...request.slice(1).flat()].some((word) => DEFINITE.has(word));
}

function isChanged(request: Request, clauseIndex: number, phrase: Phrase): boolean {
    const clause = request[clauseIndex] ?? [];
    if (REMARK_VERBS.has(clause[phrase.noun + 1] ?? '')) {
        return isOpeningRemark(request, clauseIndex, phrase);
    }
    const lead = clause.slice(0, phrase.start);
    return isObject(lead) || isWholeDestination(lead, phrase.qualified);
}

/** Whether what follows makes the noun a control's: "the mix on the reverb", "the mix from dry to wet". */
function readsAsControl(after: readonly string[]): boolean {
    return after.some((word) => word === 'from' || LEVEL_NOUN_PREPOSITIONS.has(word) || /^\d/u.test(word));
}

function leavesNounWhole(next: string | undefined): boolean {
    return next === undefined || next.endsWith('ier') || WORDS_AFTER_NOUN.has(next);
}

/** The noun's phrase with its "whole" and determiner, or null when it is not the whole project. */
function readNounPhrase(clause: readonly string[], noun: number): Phrase | null {
    if (!NOUNS.has(clause[noun] ?? '') || !leavesNounWhole(clause[noun + 1])) {
        return null;
    }
    const qualified = QUALIFIERS.has(clause[noun - 1] ?? '');
    if (!qualified && readsAsControl(clause.slice(noun + 1))) {
        return null;
    }
    const start = qualified ? noun - 1 : noun;
    if (DETERMINERS.has(clause[start - 1] ?? '')) {
        return { start: start - 1, noun, qualified };
    }
    // With neither "whole" nor a determiner only "make mix warmer" is the mix: "turn up reverb mix" is not.
    if (!qualified && clause[start - 1] !== 'make') {
        return null;
    }
    return { start, noun, qualified };
}

function readEverything(clause: readonly string[], index: number): Phrase | null {
    if (clause[index] !== 'everything' || clause[index + 1] === 'else') {
        return null;
    }
    const narrowed = clause.slice(index + 1).some((word) => PLACE_WORDS.has(word) || POINTING_WORDS.has(word));
    return narrowed ? null : { start: index, noun: index, qualified: false };
}

/**
 * Whether the request asks to change the whole mix, song or project. The phrase counts only when it is
 * itself what changes: the object of a clause's verb, or the subject of a remark that opens the request.
 * Anything else stays on the selection ("make the solo fit the mix"). The caller masks what must not
 * count first: quoted text and project names, leaving a visible filler, then created objects and
 * protection clauses.
 */
export function namesWholeProject(text: string): boolean {
    const request = text
        .split(CLAUSE_BOUNDARY)
        .map((clause) => normalizeAgentReferenceText(clause))
        .filter((clause) => clause !== '')
        .map((clause) => clause.split(' '));
    // A clause opening with a place or time narrows "everything": "in the chorus, make everything warmer".
    const narrowed = request.some((clause) => PLACE_WORDS.has(clause[0] ?? ''));
    return request.some((clause, clauseIndex) =>
        clause.some((_, index) => {
            const everything = narrowed ? null : readEverything(clause, index);
            const phrase = readNounPhrase(clause, index) ?? everything;
            return phrase !== null && isChanged(request, clauseIndex, phrase);
        })
    );
}
