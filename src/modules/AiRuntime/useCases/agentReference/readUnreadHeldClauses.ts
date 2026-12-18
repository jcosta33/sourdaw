import { PROTECTION_VERB, STAY_VERB, type Range } from './readProtectionSlots';
import { refinementProtectionForms } from './refinementProtectionForms';

/**
 * The structural backstop for held-state words. A held-state word after a protection verb or a stay verb closes a
 * protection only where the reader reads it as a closer; any other occurrence is a protection phrased in a way the
 * reader does not understand, which must refuse visibly rather than protect nothing silently. A copula or linking
 * verb right before the word makes it a description and exempts it.
 */

const HELD_WORD = new RegExp(String.raw`\b${refinementProtectionForms.heldStatePhrase}\b`, 'giu');
const VERB_OR_STAY = new RegExp(String.raw`\b(?:${PROTECTION_VERB}|${STAY_VERB})\b`, 'giu');
const SENTENCE_END = /;|[.!?](?=\s|$)/gu;
/** A copula (a contracted `'s`/`'re` included), becoming or linking verb right before a word makes it a description ("it sounds as it was"), which no closer closes after. */
const COPULA_BEFORE =
    /(?:\b(?:is|are|was|were|be|been|being|get|gets|got|getting|sounds?|feels?|seems?|looks?|sounding|feeling|seeming|looking)|['\u2019](?:s|re))\s*$/iu;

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

/**
 * The original-prompt clause of every held-state word the protection reader did not consume, from the nearest
 * protection or stay verb before it in its sentence through the word. A word with no such verb before it, or with a
 * copula or linking verb right before it, states no protection and is left alone. `consumed` holds the ranges the
 * reader itself read as a slot's closer or stripped as a member's closer; `masked` has names and quotations blanked.
 */
function readUnreadHeldClauses(prompt: string, masked: string, consumed: readonly Range[]): string[] {
    const clauses: string[] = [];
    for (const held of masked.matchAll(HELD_WORD)) {
        const word = { start: held.index, end: held.index + held[0].length };
        if (consumed.some((range) => overlaps(range, word)) || COPULA_BEFORE.test(masked.slice(0, word.start))) {
            continue;
        }
        const from = sentenceStart(masked, word.start);
        const verbs = Array.from(masked.slice(from, word.start).matchAll(VERB_OR_STAY));
        const verb = verbs.at(-1);
        if (verb !== undefined) {
            clauses.push(prompt.slice(from + verb.index, word.end).trim());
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
