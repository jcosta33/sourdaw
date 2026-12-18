import { HELD_STATE_TAIL, PROTECTION_VERB, STAY_VERB, type Range } from './readProtectionSlots';
import { refinementProtectionForms } from './refinementProtectionForms';

/**
 * The structural backstop for held-state words. A held-state word after a protection verb or a stay verb, or one that
 * ends its clause with no verb before it ("make Vocals louder, Bass locked"), closes a protection only where the
 * reader reads it as a closer; any other occurrence is a protection phrased in a way the reader does not understand,
 * which must refuse visibly rather than protect nothing silently. A copula or contracted copula right before the word
 * makes it a description and exempts it.
 */

const HELD_WORD = new RegExp(String.raw`\b${refinementProtectionForms.heldStatePhrase}\b`, 'giu');
const VERB_OR_STAY = new RegExp(String.raw`\b(?:${PROTECTION_VERB}|${STAY_VERB})\b`, 'giu');
const SENTENCE_END = /;|[.!?](?=\s|$)/gu;
/** A copula or becoming verb right before a word makes it a description, which no closer closes after. */
const COPULA_BEFORE = /(?:\b(?:is|are|was|were|be|been|being|get|gets|got|getting)|['\u2019](?:s|re))\s*$/iu;
/** A restore states the action's target state ("put the Drums back as it was", "restore the Drums as they were"), not a protection. */
const BACK_BEFORE = /\bback\s+$/iu;
const RESTORING_VERB = /\b(?:restor(?:e|es|ing)|revert(?:s|ing)?|return(?:s|ing)?|reset(?:s|ting)?)\b/iu;
/** What ends a clause before a held word's own text: a comma, semicolon, colon, dash, line break or sentence end. */
const CLAUSE_SEPARATOR = /[,;:\n\u2013\u2014]|\s-(?=\s)|[.!?](?=\s|$)/gu;
/** The first mark after a held word that ends its clause: a separator or `and`, `then` or `but`. */
const CLAUSE_BOUNDARY = /[,;:\n\u2013\u2014]|\s-(?=\s)|[.!?](?=\s|$)|\s(?:and|then|but)\s/iu;

function overlaps(left: Range, right: Range): boolean {
    return left.start < right.end && left.end > right.start;
}

/** Where the sentence holding `index` starts: right after the last sentence end before it. */
function sentenceStart(masked: string, index: number): number {
    let start = 0;
    for (const match of masked.slice(0, index).matchAll(SENTENCE_END)) {
        start = match.index + match[0].length;
    }
    return start;
}

/** Where the clause holding `index` starts: right after the last comma, semicolon, colon, dash, line break or sentence end. */
function clauseStart(masked: string, index: number): number {
    let start = 0;
    for (const match of masked.slice(0, index).matchAll(CLAUSE_SEPARATOR)) {
        start = match.index + match[0].length;
    }
    return start;
}

/** Whether only optional closing punctuation or filler follows the word before the clause ends. */
function endsClause(tail: string): boolean {
    const boundary = CLAUSE_BOUNDARY.exec(tail);
    return HELD_STATE_TAIL.test(tail.slice(0, boundary?.index ?? tail.length));
}

/**
 * The clause of one unconsumed held-state word: from the nearest protection or stay verb before it in its sentence
 * through the word, or, with no verb before it, from the start of its clause when the word ends that clause.
 */
function readHeldClause(prompt: string, masked: string, word: Range): string | null {
    const from = sentenceStart(masked, word.start);
    const verb = Array.from(masked.slice(from, word.start).matchAll(VERB_OR_STAY)).at(-1);
    if (verb !== undefined) {
        return prompt.slice(from + verb.index, word.end).trim();
    }
    const start = clauseStart(masked, word.start);
    if (!endsClause(masked.slice(word.end)) || BACK_BEFORE.test(masked.slice(0, word.start))) {
        return null;
    }
    if (RESTORING_VERB.test(masked.slice(start, word.start))) {
        return null;
    }
    return prompt.slice(start, word.end).trim();
}

/**
 * The original-prompt clause of every held-state word the protection reader did not consume. With a protection or
 * stay verb earlier in its sentence the clause runs from the nearest such verb through the word. With none, a word
 * that ends its clause (only closing punctuation or filler, then the end of the text, a sentence end, a comma,
 * semicolon, colon, dash, line break or `and`, `then` or `but`) is reported too, from the start of its clause
 * ("Bass locked", "with Bass locked"). A copula or contracted copula right before the word describes a state and
 * exempts it. `consumed` holds the ranges the reader itself read as a slot's closer or stripped as the closer of a
 * member that read something; `masked` has names and quotations blanked.
 */
function readUnreadHeldClauses(prompt: string, masked: string, consumed: readonly Range[]): string[] {
    const clauses: string[] = [];
    for (const held of masked.matchAll(HELD_WORD)) {
        const word = { start: held.index, end: held.index + held[0].length };
        if (consumed.some((range) => overlaps(range, word)) || COPULA_BEFORE.test(masked.slice(0, word.start))) {
            continue;
        }
        const clause = readHeldClause(prompt, masked, word);
        if (clause !== null) {
            clauses.push(clause);
        }
    }
    return [...new Set(clauses)];
}

/** The refusal a caller states for held-state clauses the reader could not read as a protection. */
function describeUnreadHeldRefusal(clauses: readonly string[]): string {
    const quoted = clauses.map((clause) => `"${clause}"`).join(', ');
    return `Protection clause ${quoted} holds a word this reader could not read as a protection, so the request is refused`;
}

export const unreadHeldClauses = { read: readUnreadHeldClauses, describeRefusal: describeUnreadHeldRefusal } as const;
