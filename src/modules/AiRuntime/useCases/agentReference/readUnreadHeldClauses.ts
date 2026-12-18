import { INSTRUCTION_VERB_WORDS, PROTECTION_VERB, STAY_VERB, type Range } from './readProtectionSlots';
import { refinementProtectionForms } from './refinementProtectionForms';

/**
 * The structural backstop for held-state words. A held-state word after a protection verb or a stay verb, or one with
 * no verb before it whose own list member holds no action ("make Vocals louder, Bass locked"), closes a protection
 * only where the reader reads it as a closer; any other occurrence is a protection phrased in a way the reader does
 * not understand, which must refuse visibly rather than protect nothing silently. A copula or linking verb right
 * before the word makes it a description and exempts it.
 */

const HELD_WORD = new RegExp(String.raw`\b${refinementProtectionForms.heldStatePhrase}\b`, 'giu');
const VERB_OR_STAY = new RegExp(String.raw`\b(?:${PROTECTION_VERB}|${STAY_VERB})\b`, 'giu');
const SENTENCE_END = /;|[.!?](?=\s|$)/gu;
/** A copula, becoming or linking verb right before a word makes it a description ("it sounds as it was"), which no closer closes after. */
const COPULA_BEFORE =
    /(?:\b(?:is|are|was|were|be|been|being|get|gets|got|getting|sounds?|feels?|seems?|looks?|sounding|feeling|seeming|looking)|['\u2019](?:s|re))\s*$/iu;
/**
 * A determiner, quantifier, exclusion or inclusion word, or preposition right before a word means it selects or
 * describes an object ("a fixed delay", "excluding frozen tracks", "on every locked clip"), not a state a protection holds.
 */
const MODIFIER_BEFORE =
    /\b(?:a|an|the|this|that|these|those|some|its|their|his|her|my|our|your|every|all|any|each|no|both|other|non|excluding|except|including|without|only|on|to|for|in|of|from|into|onto|across|over|at|by|like)\s+$/iu;
/** What opens a new list member before a held word: a clause separator, a joiner mark or a joiner word. */
const MEMBER_BOUNDARY =
    /[,;:\n&\u2013\u2014]|\s-(?=\s)|[.!?](?=\s|$)|\b(?:and|or|plus|with|but|yet|so|while|then)\b/giu;
const WITH_WORD = /^with$/iu;
const BASE_ACTION_VERBS = [
    'put',
    'restore',
    'revert',
    'return',
    'reset',
    'record',
    'play',
    'save',
    'use',
    'freeze',
    'mute',
    'solo',
    'pan',
    'arm',
    'send',
    'route',
];

/** A verb's plain, third-person, past and -ing forms; the final `e` is dropped and a short final consonant doubled as English does. */
function inflect(verb: string): string[] {
    const silentE = verb.endsWith('e');
    const stem = silentE ? verb.slice(0, -1) : verb;
    const doubled = /[^aeiou][aeiou][bdgmnprt]$/u.test(verb) ? `${verb}${verb.slice(-1)}` : verb;
    const third = /(?:s|sh|ch|x|z)$/u.test(verb) ? `${verb}es` : `${verb}s`;
    const past = silentE ? `${verb}d` : `${verb}ed`;
    return [verb, third, past, `${doubled}ed`, `${stem}ing`, `${doubled}ing`];
}

/** The verbs that act on a track or setting, so a held word in their member states what the action sets, never a protection. */
const ACTION_VERB = new RegExp(
    String.raw`\b(?:${[...INSTRUCTION_VERB_WORDS, ...BASE_ACTION_VERBS].flatMap(inflect).join('|')})\b`,
    'iu'
);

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
 * The list member holding `index`: the text after the last boundary before it. `verbsFrom` is where its action verbs
 * are looked for, right after the boundary; `textFrom` is where its quoted clause starts, which keeps a boundary
 * `with` ("with Bass locked") and drops any other boundary.
 */
function memberStart(masked: string, index: number): { verbsFrom: number; textFrom: number } {
    const boundary = Array.from(masked.slice(0, index).matchAll(MEMBER_BOUNDARY)).at(-1);
    if (boundary === undefined) {
        return { verbsFrom: 0, textFrom: 0 };
    }
    const verbsFrom = boundary.index + boundary[0].length;
    return { verbsFrom, textFrom: WITH_WORD.test(boundary[0]) ? boundary.index : verbsFrom };
}

/**
 * The clause of one unconsumed held-state word: from the nearest protection or stay verb before it in its sentence
 * through the word, or, with no verb before it, from the start of its list member unless a determiner, quantifier or
 * preposition stands right before the word or an action verb stands in the member before it (the word then complements that action).
 */
function readHeldClause(prompt: string, masked: string, word: Range): string | null {
    const from = sentenceStart(masked, word.start);
    const verb = Array.from(masked.slice(from, word.start).matchAll(VERB_OR_STAY)).at(-1);
    if (verb !== undefined) {
        return prompt.slice(from + verb.index, word.end).trim();
    }
    const member = memberStart(masked, word.start);
    if (
        MODIFIER_BEFORE.test(masked.slice(0, word.start)) ||
        ACTION_VERB.test(masked.slice(member.verbsFrom, word.start))
    ) {
        return null;
    }
    return prompt.slice(member.textFrom, word.end).trim();
}

/**
 * The original-prompt clause of every held-state word the protection reader did not consume. With a protection or
 * stay verb earlier in its sentence the clause runs from the nearest such verb through the word. With none, the word
 * is reported too, from the start of its own list member ("Bass locked", "with Bass locked"), unless a determiner, quantifier or
 * preposition stands right before it ("a fixed delay") or an action verb stands earlier in its member ("set the delay to fixed",
 * "put the Drums back as it was"). A copula or linking verb right before the word describes a state and exempts it.
 * `consumed` holds the ranges the reader itself read as a slot's closer or stripped as the closer of a member that
 * read something; `masked` has names and quotations blanked.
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
