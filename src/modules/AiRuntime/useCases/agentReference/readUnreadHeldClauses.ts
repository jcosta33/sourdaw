import { namesObject } from './namesProtectionObject';
import { protectionObjectForms } from './protectionObjectForms';
import { CAUSATIVE_VERB, heldCloserConsumption } from './readHeldCloserConsumption';
import { INSTRUCTION_VERB_WORDS, PROTECTION_VERB, protectionSlots, STAY_VERB, type Range } from './readProtectionSlots';
import { courtesyWords, selfClosingProtection } from './readSelfClosingProtection';
import { refinementProtectionForms } from './refinementProtectionForms';

/**
 * The structural backstop for held-state words. A held-state word after a protection verb or a stay verb closes a
 * protection only where the reader reads it as a closer; any other occurrence is a protection phrased in a way the
 * reader does not understand, which must refuse visibly rather than protect nothing silently. A finite copula or
 * linking verb right before the word makes it a description and exempts it; an -ing form does not. One exception: a
 * copula that links a causative, protection or stay verb's object to the word ("let Drums be locked") asks to hold
 * that object, so it exempts nothing (`linksCausativeObject`).
 */

const HELD_WORD = new RegExp(String.raw`\b(?:${refinementProtectionForms.heldStatePhrase})\b`, 'giu');

/**
 * A single hyphen (`-`, U+2010 or U+2011) that joins a held word directly to letters on either side makes the whole
 * compound one unit ("a fixed-gain limiter", "a phase-locked chorus", "locked-in"). A double hyphen or a spaced dash
 * joins nothing. The compound is read like any held word: it names a thing only where `findClauseStart` finds it
 * attributive, and it refuses after a protection or stay verb otherwise, so it never silences a protection by itself.
 */
const COMPOUND_BEFORE = /\p{L}+[-\u2010\u2011]$/u;
const COMPOUND_AFTER = /^[-\u2010\u2011]\p{L}+/u;

/** The held word widened over a hyphen compound it is joined into, or the word itself. */
function widenOverCompound(masked: string, word: Range): Range {
    const before = COMPOUND_BEFORE.exec(masked.slice(0, word.start));
    const after = COMPOUND_AFTER.exec(masked.slice(word.end));
    return {
        start: before === null ? word.start : before.index,
        end: after === null ? word.end : word.end + after[0].length,
    };
}
/**
 * The backstop reads `staying` and `remaining` as stay verbs ("raise Drums with Vocals staying locked") although the
 * slot readers do not, so such a clause refuses rather than protecting nothing silently.
 */
const VERB_OR_STAY = new RegExp(String.raw`\b(?:${PROTECTION_VERB}|${STAY_VERB}|staying|remaining)\b`, 'giu');
const HEAD_VERB = new RegExp(String.raw`^(?:${PROTECTION_VERB}|${STAY_VERB}|staying|remaining)$`, 'iu');
const STAY_HEAD = new RegExp(String.raw`^(?:${STAY_VERB}|staying|remaining)$`, 'iu');
/** A dot that is part of a run of two or more (an ellipsis, "Drums and Bass... locked") ends no sentence. */
const SENTENCE_END = /;|(?<!\.)\.(?=\s|$)|[!?](?=\s|$)/gu;
/**
 * A finite copula (a contracted `'s`/`'re` included), becoming or linking verb right before a word makes it a
 * description ("it sounds as it was"), which no closer closes after. An -ing form (`being`, `getting`, `sounding`,
 * `feeling`, `seeming`, `looking`) is no such exemption: after a protection verb's object it is protection wording
 * ("keep Keys sounding as it was"), so the word stays unread and refuses.
 */
const COPULA_BEFORE =
    /(?:\b(?:is|are|was|were|be|been|get|gets|got|sounds?|feels?|seems?|looks?)|['\u2019](?:s|re))\s*$/iu;

/** A determiner right before the word makes it attributive ("a fixed limiter"), not a state. */
const DETERMINER_BEFORE = /\b(?:a|an|the|this|that|these|those|some|its|their|every|each|any|no)\s+$/iu;

/** An article or possessive determiner right before the word: the only determiners that make it attributive. */
const ARTICLE_BEFORE = /\b(?:a|an|the|its|their)\s+$/iu;

/**
 * The words a protection or stay verb's own object can be made of when it is a pronoun or a quantifier ("keep these
 * locked", "keep each locked", "keep all of those locked"). A stretch of only these words after the verb makes the
 * determiner the verb's object, so the word after it is the held state and not an adjective of a following noun.
 */
const QUANTIFIER_OBJECT =
    /^(?:\s*\b(?:all|each|both|every|any|some|none|either|neither|of|this|that|these|those)\b)+\s*$/iu;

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

/**
 * A preposition right before a bare word (whitespace only between) that leads the noun phrase it opens. An action verb
 * is no lead: "keep the drum set locked" and "keep Vocals and print safe" name a protected object, so a verb before a
 * held word never makes it attributive, and a request that phrases one that way refuses rather than reading nothing.
 */
const LEAD_BEFORE = /\b(?:with|using|without)\s+$/iu;

/**
 * Whether the text from `offset` on in `masked` holds an action verb that opens an instruction (a clause start, after
 * a conjunction or after a comma) and takes an object, judged by the reader's own `opensInstructionWithObject`. A verb form that is a control noun
 * ("setting", "pan", "send") names what a protection keeps, `trim` names a track's trim control as readily as it opens
 * an instruction, a verb inside a noun phrase ("the vocals I recorded", "the drum set") opens nothing, and a listed
 * word that a closer, a joiner or punctuation follows ("keep the drums and loop locked") is a member, not a verb.
 * A causative verb whose object names a project track opens no instruction for the held word: "keep Vocals alone and
 * make Drums locked" asks to hold Drums, so the word refuses rather than dropping that protection silently, while
 * "set the delay to fixed" (nothing named) is still an instruction.
 */
function holdsOpeningActionVerb(masked: string, offset: number, end: number): boolean {
    return Array.from(masked.slice(offset, end).matchAll(ACTION_VERB)).some(
        (match) =>
            !protectionObjectForms.isControl(match[0].toLowerCase()) &&
            !/^trim/iu.test(match[0]) &&
            !(
                namesObject(masked, offset + match.index + match[0].length, end) &&
                (CAUSATIVE_VERB.test(match[0]) || namesObject(masked, offset, offset + match.index))
            ) &&
            protectionSlots.opensInstructionWithObject(
                masked,
                offset + match.index,
                offset + match.index + match[0].length
            )
    );
}

/** The joiners and courtesy words a list member may open with ("and then please ..."). */
const MEMBER_LEAD_IN = new RegExp(
    String.raw`^(?:[\s,]*(?:and|or|then|${courtesyWords})(?![\p{L}\p{N}']))*[\s,]*`,
    'iu'
);

/**
 * Whether a list member opens an instruction of its own: past joiners and courtesy words it starts on an action verb
 * that is no control noun, takes an object, and is not causative ("have the Bass locked" asks to hold Bass).
 */
function opensOwnAction(masked: string, member: Range): boolean {
    const leadIn = MEMBER_LEAD_IN.exec(masked.slice(member.start, member.end))?.[0].length ?? 0;
    const at = member.start + leadIn;
    const verb = Array.from(masked.slice(at, member.end).matchAll(ACTION_VERB)).find((match) => match.index === 0);
    return (
        verb !== undefined &&
        !protectionObjectForms.isControl(verb[0].toLowerCase()) &&
        !CAUSATIVE_VERB.test(verb[0]) &&
        protectionSlots.opensInstructionWithObject(masked, at, at + verb[0].length)
    );
}

/** Whether the text holds a held-state word. */
function holdsHeldWord(text: string): boolean {
    return text.search(HELD_WORD) !== -1;
}

/** A comma, semicolon or sentence end, which ends the object a causative verb takes. */
const OBJECT_END = /[,;]|[.!?](?=\s|$)/u;
/** A semicolon or sentence end, which ends the object of a protection or stay verb; its commas separate members. */
const LIST_OBJECT_END = /;|[.!?](?=\s|$)/u;

/**
 * Whether the finite copula right before a held word links the object of a causative, protection or stay verb to it
 * ("let Drums be locked", "make Vocals and Drums to be locked", "keep Vocals and Drums be locked", "keep Bass, Keys
 * be locked"). That copula asks to hold the object, so it describes nothing and exempts nothing. The object is any
 * phrase that names a project object, between the nearest such verb and the copula, with no semicolon or sentence end
 * in it, and no comma after a causative verb. After a protection or stay verb a comma separates members of the
 * protection list, so it ends nothing.
 */
function linksCausativeObject(beforeCopula: string): boolean {
    const head = Array.from(beforeCopula.matchAll(/\p{L}+/gu)).findLast(
        (word) => CAUSATIVE_VERB.test(word[0]) || HEAD_VERB.test(word[0])
    );
    if (head === undefined) {
        return false;
    }
    const objectStart = head.index + head[0].length;
    const objectEnd = HEAD_VERB.test(head[0]) ? LIST_OBJECT_END : OBJECT_END;
    return (
        !objectEnd.test(beforeCopula.slice(objectStart)) && namesObject(beforeCopula, objectStart, beforeCopula.length)
    );
}

/** The list joiners between members of a protection list. */
const LIST_JOINER = /\b(?:and|or|then|plus|as well as|along with)\b|[,&]/giu;

/** Where the stretch from the last list joiner before the word starts, or the verb end when no joiner stands. */
function lastMemberStart(masked: string, verbEnd: number, wordStart: number): number {
    const joiner = Array.from(masked.slice(verbEnd, wordStart).matchAll(LIST_JOINER)).at(-1);
    return joiner === undefined ? verbEnd : verbEnd + joiner.index + joiner[0].length;
}

/**
 * Whether a determiner floats on the member it follows ("keep Drums and Bass each locked"). Such a determiner
 * quantifies that member and opens no noun phrase, so the word after it is never attributive. The member's stretch runs
 * from the last list joiner before the determiner, or from the protection verb's end when none stands, up to the
 * determiner; the determiner floats when that stretch names a project object, whatever follows the name (a kind noun,
 * a possessive, a control or a figure: "keep the Keys track and the Drums track each locked", "keep Keys and Drums at
 * -3 dB each locked"). One exception: `with`, `using` or `without` right before the determiner leads the noun phrase it
 * opens ("keep the vocals loud with a fixed limiter"), so it never floats.
 */
function floatsOnNamedMember(masked: string, verbEnd: number, determinerStart: number): boolean {
    return (
        !LEAD_BEFORE.test(masked.slice(0, determinerStart)) &&
        namesObject(masked, lastMemberStart(masked, verbEnd, determinerStart), determinerStart)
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
 * word is attributive the same way when `with`, `using` or `without` stands right before it and a noun follows
 * ("keep the kick punchy with fixed attack"); a word right after an object ("keep the drums locked during the chorus")
 * has neither and still reads as a state. `word` is the held word widened over a hyphen compound, which follows the
 * same rule. An article or possessive right before the word keeps it attributive only where it opens the first noun
 * phrase after the verb or follows a lead (`leavesNamedObjectUnread`). The noun after it is read from the original prompt, since masking blanks a project name ("a phase-locked
 * Chorus") and a name is as much a noun as any other word.
 */
function findClauseStart(
    prompt: string,
    masked: string,
    word: Range,
    protectStretches: readonly Range[]
): number | undefined {
    const wordStart = word.start;
    const verb = findProtectionVerb(masked, wordStart, protectStretches);
    if (verb === undefined) {
        return undefined;
    }
    const determiner = DETERMINER_BEFORE.exec(masked.slice(0, wordStart));
    // Only pronoun and quantifier words between the last list joiner (or the verb) and the word make the determiner
    // the member's own object, so the word after it is the held state, whatever follows ("since", "during"); the word
    // after any other determiner modifies the noun that follows. A member earlier in the list never decides this.
    const isVerbObject =
        determiner !== null &&
        QUANTIFIER_OBJECT.test(masked.slice(lastMemberStart(masked, verb.end, wordStart), wordStart));
    const opensNounPhrase = determiner !== null && !floatsOnNamedMember(masked, verb.end, determiner.index);
    const leadsNoun = opensNounPhrase || LEAD_BEFORE.test(masked.slice(0, wordStart));
    const attributive = leadsNoun && !isVerbObject && NOUN_AFTER.test(prompt.slice(word.end));
    const exemptAttributive = attributive && !leavesNamedObjectUnread(masked, verb.end, wordStart);
    if (exemptAttributive || holdsOpeningActionVerb(masked, verb.end, wordStart)) {
        return undefined;
    }
    return readQuoteStart(masked, verb);
}

/**
 * Where the quote of a clause headed by `verb` starts. A protection verb opens its own clause ("keep Drums locked"), so
 * the quote starts at it. A stay verb follows its subject ("Bass stays frozen"), so the quote starts where that clause
 * does, after the last hard boundary before the verb, and the musician reads the track the clause names.
 */
function readQuoteStart(masked: string, verb: Range): number {
    if (STAY_HEAD.test(masked.slice(verb.start, verb.end))) {
        return heldCloserConsumption.leadStart(masked, verb.start);
    }
    return verb.start;
}

/**
 * Whether an attributive-looking held word would silence a protection. An article or possessive right before the word
 * keeps it attributive only where it opens the first noun phrase after the verb (only whitespace between them: "keep
 * a locked state") or where `with`, `using` or `without` stands right before it ("keep the vocals loud with a fixed
 * limiter"). Any other stretch before that article holds a member (a pronoun, a selection phrase, an unresolved
 * word or a name) that reads nothing, so the word refuses ("keep it at the fixed level", "keep Keys at the fixed
 * level"); that stretch is judged by its text, never by whether it names an object. With no article, a bare `with`,
 * `using` or `without` keeps the word attributive, and a quantifier or demonstrative ("each", "these", "any") or
 * any other determiner leaves it unread once the stretch names a project object, so the held word refuses instead
 * of being exempted by a trailing word such as "tonight".
 */
function leavesNamedObjectUnread(masked: string, verbEnd: number, wordStart: number): boolean {
    const before = masked.slice(0, wordStart);
    const article = ARTICLE_BEFORE.exec(before);
    if (article === null) {
        return namesObject(masked, verbEnd, wordStart) && !LEAD_BEFORE.test(before);
    }
    const opensFirstNounPhrase = article.index >= verbEnd && before.slice(verbEnd, article.index).trim() === '';
    return !opensFirstNounPhrase && !LEAD_BEFORE.test(before.slice(0, article.index));
}

/**
 * Whether the verb can head the clause of a held word after it. Every verb can but `protect`, which needs no closing
 * word: it claims the word only in one of the stretches its caller gives, the one starting at its end, and past a
 * project object. A later "to be safe", a quality such as "safe headroom" and a word beside a track it already
 * protects are left to the verbs before it.
 */
function claimsHeldWord(masked: string, verb: Range, wordStart: number, protectStretches: readonly Range[]): boolean {
    if (!selfClosingProtection.opensProtect(masked, verb.start)) {
        return true;
    }
    return (
        protectStretches.some((stretch) => stretch.start === verb.end && wordStart < stretch.end) &&
        namesObject(masked, verb.end, wordStart)
    );
}

/** The nearest protection or stay verb before a held word in its sentence that can head its clause. */
function findProtectionVerb(masked: string, wordStart: number, protectStretches: readonly Range[]): Range | undefined {
    const from = sentenceStart(masked, wordStart);
    return Array.from(masked.slice(from, wordStart).matchAll(VERB_OR_STAY), (match) => ({
        start: from + match.index,
        end: from + match.index + match[0].length,
    })).findLast((verb) => claimsHeldWord(masked, verb, wordStart, protectStretches));
}

/**
 * The original-prompt clause of every held-state word the protection reader did not consume, from the nearest
 * protection or stay verb before it in its sentence through the word. A word with no such verb before it, or with a
 * copula or linking verb right before it, states no protection and is left alone. `consumed` holds the ranges the
 * reader itself read as a slot's closer or stripped as a member's closer; `masked` has names and quotations blanked.
 * `withheld` holds the closers the reader recognised but withheld because a member naming a track read nothing: each
 * is reported from its protection or stay verb through the word, and no exemption applies to it, since its
 * protection names a project track. `protectStretches` holds the stretches in which a `protect` can still claim a word.
 */
function readUnreadHeldClauses(input: {
    prompt: string;
    masked: string;
    consumed: readonly Range[];
    withheld: readonly Range[];
    protectStretches: readonly Range[];
}): string[] {
    const { prompt, masked, consumed, withheld, protectStretches } = input;
    const clauses: string[] = [];
    for (const held of masked.matchAll(HELD_WORD)) {
        const word = widenOverCompound(masked, { start: held.index, end: held.index + held[0].length });
        if (withheld.some((range) => overlaps(range, word))) {
            const verb = findProtectionVerb(masked, word.start, protectStretches);
            const start = verb === undefined ? sentenceStart(masked, word.start) : readQuoteStart(masked, verb);
            clauses.push(prompt.slice(start, word.end).trim());
            continue;
        }
        const before = masked.slice(0, word.start);
        const copula = COPULA_BEFORE.exec(before);
        if (
            consumed.some((range) => overlaps(range, word)) ||
            (copula !== null && !linksCausativeObject(before.slice(0, copula.index)))
        ) {
            continue;
        }
        const clauseStart = findClauseStart(prompt, masked, word, protectStretches);
        if (clauseStart !== undefined) {
            clauses.push(prompt.slice(clauseStart, word.end).trim());
        }
    }
    return dropNestedClauses([...new Set(clauses)]);
}

/**
 * A clause that is a strict prefix of another reported clause quotes the same words twice ("keep the Overall Level
 * locked" inside "keep the Overall Level locked and Bass locked"), so only the longest is reported. The longest
 * clause is never dropped, so a request that reported clauses still reports at least one.
 */
function dropNestedClauses(clauses: readonly string[]): string[] {
    return clauses.filter(
        (clause) => !clauses.some((other) => other.length > clause.length && other.startsWith(clause))
    );
}

/**
 * The clause problem a caller states for held-state clauses the reader could not read as a protection. It says
 * nothing of the consequence, which the callers that use it append for their own route: the bridge ("so the request
 * is refused") and refinement ("so the request needs clarifying"). The vibe schedule and the perceptual decline state
 * their own text and do not use it.
 */
function describeUnreadHeldRefusal(clauses: readonly string[]): string {
    const quoted = clauses.map((clause) => `"${clause}"`).join(', ');
    return clauses.length === 1
        ? `Could not tell which tracks the protection ${quoted} keeps unchanged`
        : `Could not tell which tracks the protections ${quoted} keep unchanged`;
}

/**
 * How to restate a protection the app could not read: name each track to leave alone. The example shows the form, not a
 * project track, because no track name is safe to suggest without knowing which tracks the musician means to leave
 * alone (a named track may be the one the request changes, and following the suggestion would block that change).
 */
function describeUnreadHeldRemedy(): string {
    return 'Name each track to leave alone, for example "keep <track name> unchanged"';
}

export const unreadHeldClauses = {
    read: readUnreadHeldClauses,
    holdsHeldWord,
    opensOwnAction,
    describeRefusal: describeUnreadHeldRefusal,
    describeRemedy: describeUnreadHeldRemedy,
} as const;
