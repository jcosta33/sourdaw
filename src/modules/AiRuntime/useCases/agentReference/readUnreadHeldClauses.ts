import { protectionObjectForms } from './protectionObjectForms';
import { INSTRUCTION_VERB_WORDS, PROTECTION_VERB, protectionSlots, STAY_VERB, type Range } from './readProtectionSlots';
import { refinementProtectionForms } from './refinementProtectionForms';

/**
 * The structural backstop for held-state words. A held-state word after a protection verb or a stay verb closes a
 * protection only where the reader reads it as a closer; any other occurrence is a protection phrased in a way the
 * reader does not understand, which must refuse visibly rather than protect nothing silently. A copula or linking
 * verb right before the word makes it a description and exempts it.
 */

/**
 * A hyphen right before or after the whole phrase joins it into a compound ("a fixed-gain limiter", "a phase-locked
 * chorus"), which names a thing and never states a held state, so such a phrase is not a held word at all.
 */
const HELD_WORD = new RegExp(
    String.raw`(?<![-\u2010\u2011])\b(?:${refinementProtectionForms.heldStatePhrase})\b(?![-\u2010\u2011])`,
    'giu'
);
const VERB_OR_STAY = new RegExp(String.raw`\b(?:${PROTECTION_VERB}|${STAY_VERB})\b`, 'giu');
const SENTENCE_END = /;|[.!?](?=\s|$)/gu;
/** A copula (a contracted `'s`/`'re` included), becoming or linking verb right before a word makes it a description ("it sounds as it was"), which no closer closes after. */
const COPULA_BEFORE =
    /(?:\b(?:is|are|was|were|be|been|being|get|gets|got|getting|sounds?|feels?|seems?|looks?|sounding|feeling|seeming|looking)|['\u2019](?:s|re))\s*$/iu;

/** A determiner right before the word makes it attributive ("a fixed limiter"), not a state. */
const DETERMINER_BEFORE = /\b(?:a|an|the|this|that|these|those|some|its|their|every|each|any|no)\s+$/iu;

/** A determiner that stands as a pronoun when it is the verb's own object ("keep these locked during the mixdown"). */
const PRONOUN_DETERMINER = /^(?:this|that|these|those)\s+$/iu;

/**
 * A letter word right after a held word, whitespace only between, that modifies a noun: any word but a conjunction,
 * a preposition or a closing courtesy ("a fixed limiter", never "keep these locked to the grid").
 */
const NOUN_AFTER =
    /^\s+(?!(?:and|or|but|then|so|to|at|in|on|for|with|from|until|while|by|please|thanks|now|too|again)\b)\p{L}/iu;

/** One action verb word in its plain, -s, -ed and -ing forms, a doubled final consonant included ("cutting"). */
function verbForms(word: string): string {
    const stem = word.endsWith('e') ? word.slice(0, -1) : word;
    const last = word.slice(-1);
    return `${word}s?|${word}d|${stem}ed|${stem}ing|${word}${last}ed|${word}${last}ing`;
}
/**
 * The words that open an instruction beyond the ones that end a protection clause. This wider list only decides
 * whether a held word belongs to a later instruction. It never ends a protection clause, because a word in it can be
 * a noun member of the protection list ("the return bus").
 */
const BACKSTOP_ONLY_VERB_WORDS: readonly string[] = [
    'change',
    'undo',
    'swap',
    'return',
    'restore',
    'revert',
    'reset',
    'put',
    'have',
    'play',
    'save',
    'use',
    'print',
    'loop',
    'record',
    'freeze',
];
/** Every form of the clause-ending verbs and the backstop-only verbs. */
const ACTION_VERB = new RegExp(
    String.raw`\b(?:${[...INSTRUCTION_VERB_WORDS, ...BACKSTOP_ONLY_VERB_WORDS].map(verbForms).join('|')})\b`,
    'giu'
);

/** A preposition or action verb right before a bare word (whitespace only between) that leads the noun phrase it opens. */
const LEAD_BEFORE = new RegExp(String.raw`(?:\b(?:with|using|without)|${ACTION_VERB.source})\s+$`, 'iu');

/**
 * Whether the text from `offset` on in `masked` holds an action verb that opens an instruction (a clause start, after
 * a conjunction or after a comma) and takes an object, judged by the reader's own `opensInstructionWithObject`. A verb form that is a control noun
 * ("setting", "pan", "send") names what a protection keeps, `trim` names a track's trim control as readily as it opens
 * an instruction, a verb inside a noun phrase ("the vocals I recorded", "the drum set") opens nothing, and a listed
 * word that a closer, a joiner or punctuation follows ("keep the drums and loop locked") is a member, not a verb.
 */
function holdsOpeningActionVerb(masked: string, offset: number, end: number): boolean {
    return Array.from(masked.slice(offset, end).matchAll(ACTION_VERB)).some(
        (match) =>
            !protectionObjectForms.isControl(match[0].toLowerCase()) &&
            !/^trim/iu.test(match[0]) &&
            protectionSlots.opensInstructionWithObject(
                masked,
                offset + match.index,
                offset + match.index + match[0].length
            )
    );
}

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
 * Where the clause of a held word starts: its nearest protection or stay verb in the sentence. No such verb, an
 * action verb between that verb and the word that opens an instruction (the word belongs to that later instruction:
 * "set the delay to fixed") or a determiner right before a word that modifies a noun after it (it is attributive:
 * "a fixed limiter", never "keep these locked", where the determiner is the verb's own object) leaves no clause. A bare
 * word is attributive the same way when `with`, `using`, `without` or an action verb stands right before it and a noun
 * follows ("keep the kick punchy with fixed attack", "keep it loud and use fixed release times"); a word right after
 * an object ("keep the drums locked during the chorus") has neither and still reads as a state.
 */
function findClauseStart(masked: string, wordStart: number, wordEnd: number): number | undefined {
    const from = sentenceStart(masked, wordStart);
    const verb = Array.from(masked.slice(from, wordStart).matchAll(VERB_OR_STAY)).at(-1);
    if (verb === undefined) {
        return undefined;
    }
    const verbEnd = from + verb.index + verb[0].length;
    const determiner = DETERMINER_BEFORE.exec(masked.slice(0, wordStart));
    // A demonstrative right after the verb is its pronoun object, so the word after it is the held state, whatever
    // follows ("since", "during"); the word after any other determiner modifies the noun that follows.
    const isVerbObject =
        determiner !== null &&
        PRONOUN_DETERMINER.test(determiner[0]) &&
        masked.slice(verbEnd, determiner.index).trim() === '';
    const leadsNoun = determiner !== null || LEAD_BEFORE.test(masked.slice(0, wordStart));
    const attributive = leadsNoun && !isVerbObject && NOUN_AFTER.test(masked.slice(wordEnd));
    return attributive || holdsOpeningActionVerb(masked, verbEnd, wordStart) ? undefined : from + verb.index;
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
        const clauseStart = findClauseStart(masked, word.start, word.end);
        if (clauseStart !== undefined) {
            clauses.push(prompt.slice(clauseStart, word.end).trim());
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
