/**
 * Decides whether a held-state word (`locked`, `frozen`, `fixed`, `safe`, `as it was`, `as they were`) inside a
 * headless piece (no protection verb opening the piece) closes a protection slot. Structural inputs keep this file free
 * of a cycle with `readProtectionSlots.ts`.
 */

import { ROLE_FAMILY_NAME } from './namesProtectionObject';

/**
 * The words that end a protection clause where an instruction opens (a bare `and` before one closes the slot). The
 * list is kept narrow on purpose: a word such as `return`, `loop` or `record` can be a noun member of a protection
 * list ("keep the drums and return bus unchanged"), and a word that cuts the clause drops the members before it. The
 * backstop that reads held words widens this list for its own, separate question and never ends a clause with it.
 */
export const INSTRUCTION_VERB_WORDS: readonly string[] = [
    'turn',
    'set',
    'make',
    'raise',
    'lower',
    'boost',
    'cut',
    'reduce',
    'increase',
    'decrease',
    'add',
    'create',
    'remove',
    'delete',
    'rename',
    'insert',
    'copy',
    'duplicate',
    'trim',
    'split',
    'quantize',
    'transpose',
    'normalize',
    'bring',
    'apply',
    'load',
    'import',
    'export',
    'bounce',
    'render',
];
export const INSTRUCTION_VERBS = String.raw`(?:${INSTRUCTION_VERB_WORDS.join('|')})`;
const INSTRUCTION_VERB_END = new RegExp(String.raw`\b${INSTRUCTION_VERBS}\s*$`, 'iu');

type HeadlessHeldCloserInput = {
    masked: string;
    from: number;
    matchIndex: number;
    closerEnd: number;
    end: number;
    word: string;
    stayVerbBefore: RegExp;
    heldStateTail: RegExp;
    tailStatesAction: (tail: string) => boolean;
    statesAction: (member: string) => boolean;
    intensifierWords: string;
};

export type HeadlessHeldCloserResult = { closes: boolean; verbless: boolean };

const NO_CLOSE: HeadlessHeldCloserResult = { closes: false, verbless: false };
const VERBLESS_CLOSE: HeadlessHeldCloserResult = { closes: true, verbless: true };
const STAY_CLOSE: HeadlessHeldCloserResult = { closes: true, verbless: false };

const YET_PREFIX = /^\s*,?\s*yet\b/iu;
const UNMUTE_ACTION_HEAD = /^(?:unmute|unsolo|disarm)\b/iu;
const FOLLOWING_CLAUSE_CONTENT = /[\p{L}\p{N}\u25A1]/u;
const NON_BREAK_HARD_BOUNDARY = /[;.!?]/gu;
const PROTECTION_VERB_TOKEN = /\b(?:leave|leaving|keep|keeping|preserve|preserving|retain|retaining)\b/giu;
const ANY_CLOSER_WORD =
    /\b(?:alone|intact|unchanged|untouched|the\s+same|as\s+(?:it\s+)?is|as\s+proposed|the\s+way\s+it\s+is|as\s+they\s+are|locked|frozen|fixed|safe|as\s+it\s+was|as\s+they\s+were)\b/iu;
const OPEN_PROTECTION_END = /[:\n]\s*(?:[-\u2022*]\s*)?$/u;
const OPEN_PROTECTION_JOINER_END = /(?:,|(?:\b(?:and|or)\b|&))\s*\n\s*$/iu;
const COPULA_ADVERB = String.raw`(?:\s+(?:not|never|still|already|now|currently|really|pretty|very|kinda|quite))?`;
const COPULA_OR_LINKING_END = new RegExp(
    String.raw`(?:(?:\b(?:is|are|was|were|be|been|being|get|gets|got|getting|sounds?|feels?|seems?|looks?|becomes?|became|staying|remaining|isn['\u2019]t|aren['\u2019]t|wasn['\u2019]t|weren['\u2019]t|don['\u2019]t|doesn['\u2019]t|didn['\u2019]t|can['\u2019]t|won['\u2019]t)|['\u2019](?:s|re))${COPULA_ADVERB})$`,
    'iu'
);
const COMPLEMENT_PARTICLE_END = /\b(?:to|back)$/iu;
const WITH_BEFORE = /\bwith\s+/iu;
const LIST_OR_CLAUSE_SPLIT = /\s*,\s*|\b(?:and|or)\b|&/iu;
const LEADING_JOINERS = /^\s*(?:(?:and|or|but|then|so|please)\b[\s,]*)*/iu;
const FIRST_TOKEN = /^\s*([^\s,]+)/u;
const EXTRA_ACTION_HEAD =
    /^(?:record|restore|revert|put|reset|print|loop|freeze|play|save|use|undo|swap|change|have|get|make|set|let|skip|ignore|add|apply)\b/iu;
const CAUSATIVE_HEAD = /^(?:make|set|have|get|let)$/iu;
const RESTORATION_OR_MANNER_HEAD = /^(?:restore|revert|put|reset|record|render|bounce|export|duplicate|print)$/iu;
const AS_IT_WAS_WORD = /^as\s+(?:it\s+was|they\s+were)$/iu;
const VALUE_NUMBER_OR_PERCENT = /[\d%]/u;
const BARE_OBJECT_END_TOKEN =
    /^(?:it|them|me|us|one|ones|tracks?|channels?|buses?|groups?|clips?|regions?|stems?|returns?|vca|mix|master|click|main|stereo|fx|pan|panning|solo|mute|gain|volume|fader|level|arm|sends?|routing|output|settings?|trim|delay|tempo|bpm|\u25A1+)$/iu;

function tailYetStatesAction(
    tail: string,
    statesAction: (member: string) => boolean,
    hasFollowingClause: boolean
): boolean {
    const match = YET_PREFIX.exec(tail);
    if (match === null) {
        return false;
    }
    const afterYet = tail.slice(match[0].length);
    if (afterYet.trim() === '') {
        return hasFollowingClause;
    }
    return statesAction(afterYet) || UNMUTE_ACTION_HEAD.test(afterYet.trimStart());
}

function precededByOpenProtectionList(prefix: string): boolean {
    if (!OPEN_PROTECTION_END.test(prefix) && !OPEN_PROTECTION_JOINER_END.test(prefix)) {
        return false;
    }
    let start = 0;
    for (const match of prefix.matchAll(NON_BREAK_HARD_BOUNDARY)) {
        start = match.index + match[0].length;
    }
    const stretch = prefix.slice(start);
    const lastVerb = Array.from(stretch.matchAll(PROTECTION_VERB_TOKEN)).at(-1);
    if (lastVerb === undefined) {
        return false;
    }
    return !ANY_CLOSER_WORD.test(stretch.slice(lastVerb.index + lastVerb[0].length));
}

function isBareObject(segment: string): boolean {
    const trimmed = segment.trim();
    if (trimmed === '' || VALUE_NUMBER_OR_PERCENT.test(trimmed)) {
        return false;
    }
    const lastToken = trimmed.split(/\s+/u).at(-1);
    if (lastToken === undefined) {
        return false;
    }
    return BARE_OBJECT_END_TOKEN.test(lastToken) || ROLE_FAMILY_NAME.test(lastToken);
}

function opensWithActionVerb(text: string, statesAction: (member: string) => boolean): boolean {
    const stripped = text.replace(LEADING_JOINERS, '');
    return statesAction(stripped) || EXTRA_ACTION_HEAD.test(stripped);
}

function closesVerblessNoJoiner(
    beforeNoIntensifier: string,
    word: string,
    statesAction: (member: string) => boolean
): HeadlessHeldCloserResult {
    const split = LIST_OR_CLAUSE_SPLIT.exec(beforeNoIntensifier);
    if (split === null) {
        return opensWithActionVerb(beforeNoIntensifier, statesAction) ? NO_CLOSE : VERBLESS_CLOSE;
    }
    const firstWord = FIRST_TOKEN.exec(beforeNoIntensifier.replace(LEADING_JOINERS, ''))?.[1] ?? '';
    if (CAUSATIVE_HEAD.test(firstWord) || (RESTORATION_OR_MANNER_HEAD.test(firstWord) && AS_IT_WAS_WORD.test(word))) {
        return NO_CLOSE;
    }
    return VERBLESS_CLOSE;
}

function closesAfterInstructionVerb(beforeNoIntensifier: string): HeadlessHeldCloserResult {
    const split = LIST_OR_CLAUSE_SPLIT.exec(beforeNoIntensifier);
    if (split === null || isBareObject(beforeNoIntensifier.slice(0, split.index))) {
        return NO_CLOSE;
    }
    return VERBLESS_CLOSE;
}

function closesVerbless(input: {
    prefix: string;
    before: string;
    word: string;
    intensifierWords: string;
    statesAction: (member: string) => boolean;
}): HeadlessHeldCloserResult {
    const { prefix, before, word, intensifierWords, statesAction } = input;
    if (precededByOpenProtectionList(prefix)) {
        return NO_CLOSE;
    }
    const trailingIntensifier = new RegExp(String.raw`\s+${intensifierWords}\s*$`, 'iu');
    const beforeNoIntensifier = before.replace(trailingIntensifier, '').trimEnd();
    if (COPULA_OR_LINKING_END.test(beforeNoIntensifier) || COMPLEMENT_PARTICLE_END.test(beforeNoIntensifier)) {
        return NO_CLOSE;
    }
    if (WITH_BEFORE.test(beforeNoIntensifier)) {
        return VERBLESS_CLOSE;
    }
    if (INSTRUCTION_VERB_END.test(prefix)) {
        return closesAfterInstructionVerb(beforeNoIntensifier);
    }
    return closesVerblessNoJoiner(beforeNoIntensifier, word, statesAction);
}

/**
 * Decides whether a held-state match inside a headless piece closes a protection slot, distinguishing stay-verb
 * closures (`verbless: false`) from verbless held-state closures (`verbless: true`).
 */
function closes(input: HeadlessHeldCloserInput): HeadlessHeldCloserResult {
    const { masked, from, matchIndex, closerEnd, end, word } = input;
    const before = masked.slice(from, from + matchIndex);
    const tail = masked.slice(closerEnd, end);
    const standardTail = input.heldStateTail.test(tail) || input.tailStatesAction(tail);
    if (input.stayVerbBefore.test(before) && standardTail) {
        return STAY_CLOSE;
    }
    const hasFollowingClause = FOLLOWING_CLAUSE_CONTENT.test(masked.slice(end));
    if (!standardTail && !tailYetStatesAction(tail, input.statesAction, hasFollowingClause)) {
        return NO_CLOSE;
    }
    return closesVerbless({
        prefix: masked.slice(0, from),
        before,
        word,
        intensifierWords: input.intensifierWords,
        statesAction: input.statesAction,
    });
}

export const headlessHeldCloser = { closes } as const;
