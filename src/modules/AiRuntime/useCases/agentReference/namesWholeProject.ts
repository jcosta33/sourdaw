import { CREATED_OBJECT_NOUN } from './batchLocalBindingProducers';
import { CLAUSE_BOUNDARY } from './findNamedRoleFamilies';
import { normalizeAgentReferenceText } from './normalizeAgentReferenceText';
import { PROJECT_SETTING } from './protectionObjectForms';
import { WHOLE_PROJECT_NOUNS, WHOLE_QUALIFIERS } from './wholeProjectWords';

const NOUNS: ReadonlySet<string> = new Set(WHOLE_PROJECT_NOUNS);
const QUALIFIERS: ReadonlySet<string> = new Set(WHOLE_QUALIFIERS);
const DETERMINERS: ReadonlySet<string> = new Set(['a', 'an', 'the', 'this', 'that', 'my', 'our', 'your']);
const PRONOUNS: ReadonlySet<string> = new Set(['it', 'this', 'that', 'these', 'those', 'them']);
/** Verbs that ask about what they name and change nothing: "describe the project". */
const READING_VERBS: ReadonlySet<string> = new Set([
    ...['analyse', 'analyze', 'describe', 'explain', 'list', 'review', 'show', 'summarise', 'summarize'],
]);

/** Prepositions and subordinators that make the phrase after them a place or a comparison. "up" in "warm up" is neither. */
const PHRASE_LEADS: ReadonlySet<string> = new Set([
    ...['about', 'above', 'across', 'after', 'against', 'along', 'among', 'around', 'as', 'at', 'before'],
    ...['behind', 'below', 'beneath', 'beside', 'between', 'by', 'during', 'for', 'from', 'in', 'inside'],
    ...['into', 'like', 'near', 'of', 'on', 'onto', 'outside', 'over', 'past', 'per', 'through', 'throughout'],
    ...['to', 'toward', 'towards', 'under', 'underneath', 'versus', 'via', 'vs', 'with', 'within', 'without'],
    ...['although', 'because', 'if', 'once', 'since', 'so', 'than', 'though', 'till', 'unless', 'until'],
    ...['when', 'whenever', 'where', 'wherever', 'whereas', 'whether', 'while', 'whilst'],
]);
/** The leads "the whole mix" stays the thing changed after: "add warmth to the whole mix". */
const QUALIFIED_LEADS: ReadonlySet<string> = new Set(['to', 'on', 'of']);
/** Words after "everything" that narrow it to a place or a time. */
const NARROWING_WORDS: ReadonlySet<string> = new Set([
    ...['across', 'after', 'around', 'at', 'before', 'between', 'during', 'for', 'from', 'here', 'in', 'inside'],
    ...['into', 'near', 'on', 'over', 'there', 'through', 'throughout', 'till', 'under', 'until', 'when'],
    ...['while', 'within'],
]);

/** Whether the noun only qualifies what follows it: "the mix bus", "the project tempo", "the song's key". */
function modifiesNextWord(tokens: readonly string[], index: number): boolean {
    const next = tokens[index + 1];
    if (next === undefined) {
        return false;
    }
    const nextTwo = `${next} ${tokens[index + 2] ?? ''}`;
    return (
        next === 'key' ||
        next === 's' ||
        CREATED_OBJECT_NOUN.test(next) ||
        PROJECT_SETTING.test(next) ||
        PROJECT_SETTING.test(nextTwo)
    );
}

/**
 * Whether what comes ahead of the phrase leaves it unchanged: a pronoun is then the thing changed
 * ("turn it down to make the mix clearer"), and a reading verb changes nothing.
 */
function leadsToNoChange(tokens: readonly string[], phraseStart: number): boolean {
    return tokens.slice(0, phraseStart).some((token) => PRONOUNS.has(token) || READING_VERBS.has(token));
}

type NounPhrase = { start: number; qualified: boolean };

/** The noun's phrase with its "whole" and determiner, or null when the words before it may make it part of another. */
function readNounPhrase(tokens: readonly string[], index: number): NounPhrase | null {
    let start = index;
    const qualified = QUALIFIERS.has(tokens[start - 1] ?? '');
    if (qualified) {
        start -= 1;
    }
    if (DETERMINERS.has(tokens[start - 1] ?? '')) {
        return { start: start - 1, qualified };
    }
    // With neither "whole" nor a determiner only "make mix warmer" is the mix: "turn up reverb mix" is not.
    if (!qualified && tokens[start - 1] !== 'make') {
        return null;
    }
    return { start, qualified };
}

function changesWholeNoun(tokens: readonly string[], index: number): boolean {
    if (!NOUNS.has(tokens[index] ?? '') || modifiesNextWord(tokens, index)) {
        return false;
    }
    const phrase = readNounPhrase(tokens, index);
    if (phrase === null || leadsToNoChange(tokens, phrase.start)) {
        return false;
    }
    const lead = tokens[phrase.start - 1] ?? '';
    return !PHRASE_LEADS.has(lead) || (phrase.qualified && QUALIFIED_LEADS.has(lead));
}

function changesEverything(tokens: readonly string[], index: number): boolean {
    if (tokens[index] !== 'everything' || tokens[index + 1] === 'else') {
        return false;
    }
    const narrowed = tokens.slice(index + 1).some((token) => NARROWING_WORDS.has(token));
    return !narrowed && !PHRASE_LEADS.has(tokens[index - 1] ?? '') && !leadsToNoChange(tokens, index);
}

/**
 * Whether the request asks to change the whole mix, song or project, read clause by clause. A phrase
 * that could as well be a place is not one ("make it sit better in the mix"), and a clause opening
 * with a place or time narrows "everything" ("in the chorus, make everything warmer"). The caller
 * masks what must not count first: quoted text and project names, leaving a visible filler, then
 * created objects and protection clauses.
 */
export function namesWholeProject(text: string): boolean {
    const clauses = text.split(CLAUSE_BOUNDARY).map((clause) => normalizeAgentReferenceText(clause).split(' '));
    const narrowed = clauses.some((tokens) => NARROWING_WORDS.has(tokens[0] ?? ''));
    return clauses.some((tokens) =>
        tokens.some((_, index) => changesWholeNoun(tokens, index) || (!narrowed && changesEverything(tokens, index)))
    );
}
