import { CONNECTIVE_WORDS } from './protectionObjectForms';

// The courtesy words a request opens with ahead of its verb, any number in any order, joined by any run of
// whitespace and punctuation, and nothing else.
export const courtesyWords = String.raw`(?:please|can\s+you|could\s+you|would\s+you|just|now|ok|okay|actually|also|hi|hey|hello|thanks|thank\s+you|kindly|sorry)`;

/**
 * A lookbehind that holds where a verb opens a clause: at the start of the text, after a mark that ends or sets apart
 * what stands before it, or after a word that joins clauses, with only courtesy words between. Anywhere else the verb
 * belongs to the clause it stands in, as in the purpose "add a limiter to protect the Drums".
 */
const CLAUSE_OPENING = String.raw`(?<=(?:^|[.!?;:,\n([{—&]|(?<=\s)[-–]|(?<![\p{L}\p{N}'’-])(?:and|but|then|so|plus|while|whilst))\s*(?:${courtesyWords}(?![\p{L}\p{N}'])\s*)*)`;

/**
 * The protection verbs that protect their object without a closing word where they open a clause ("protect the Vocals",
 * "preserve the Keys and lower Guitar"). The other protection verbs name an object that may be a plain noun ("keep
 * the groove", "keep the hold time"), so they protect only once a closing word follows.
 */
const SELF_CLOSING_PROTECTION_VERB = String.raw`(?:protect|protecting|preserve|preserving)`;

/** `protect` is a protection verb only where it opens a clause; anywhere else it is a plain word. */
export const CLAUSE_OPENING_PROTECT = String.raw`${CLAUSE_OPENING}(?:protect|protecting)`;

const clauseOpeningSelfClosingPattern = new RegExp(
    String.raw`${CLAUSE_OPENING}${SELF_CLOSING_PROTECTION_VERB}(?![\p{L}\p{N}])`,
    'iuy'
);
/**
 * The words that end the object of a self-closing protection because they open a clause of their own (`while`,
 * `whilst` and `when`, `as` before a subject pronoun as in "as you lower Guitar", `by` before an -ing word as in "by
 * lowering Guitar") or state a relation, a place or a stretch (`between`, `among`, `across`, `in`). `as well as` is no
 * such word: it joins members of the object. `of` and `on` are none either: they name a control's owner. A place word a
 * hyphen joins to another word is part of that compound and ends nothing ("fade-in"), except "in-between", which is a
 * place word itself.
 */
const OBJECT_END_WORD =
    /\b(?:while|whilst|when|as\s+(?:you|we|I)|by\s+\w+ing|(?<![\p{L}\p{N}][-\u2010\u2011])(?:in[-\u2010\u2011]between|between|among|across|in)(?![-\u2010\u2011][\p{L}\p{N}]))\b/iu;

/** Whether the verb at `verbStart` protects its object with no closing word after it. */
function closesItself(masked: string, verbStart: number): boolean {
    clauseOpeningSelfClosingPattern.lastIndex = verbStart;
    return clauseOpeningSelfClosingPattern.test(masked);
}

const clauseOpeningProtectPattern = new RegExp(CLAUSE_OPENING_PROTECT, 'iuy');

/** Whether `protect` opens a clause at `verbStart`. */
function opensProtect(masked: string, verbStart: number): boolean {
    clauseOpeningProtectPattern.lastIndex = verbStart;
    return clauseOpeningProtectPattern.test(masked);
}

/** A mark that sets what follows apart from the object: a spaced hyphen or en dash, an em dash, an opening bracket. */
const ASIDE_MARK = /\s[-–](?=\s)|—|[([{]/gu;

/** A word, a masked project name, or the mark a quotation opens with (its content is masked to spaces). */
const MEMBER_EVIDENCE = /[\p{L}\p{N}□]+|["'“‘]/gu;

/** Where the slot reader says the object of a self-closing protection may give way to the next instruction. */
type InstructionBoundary = {
    separators: RegExp;
    opensInstruction: (textAfterSeparator: string) => boolean;
};

/** Whether the text holds a member: more than connective words, so a mark right after the verb ends nothing. */
function holdsMember(text: string): boolean {
    const evidence = text.match(MEMBER_EVIDENCE) ?? [];
    return evidence.some((word) => !CONNECTIVE_WORDS.has(word.toLowerCase()));
}

/**
 * Where the object of a self-closing protection ends, from the end of its verb: at the end of its piece, at the first
 * object-ending word above, whose clause or phrase names no further member, or, once a member stands before it, at an
 * aside mark or at a separator whose following text opens an instruction. The earliest cut wins and the separator is
 * left out. The cut is this slot's alone, never a general clause boundary, since a closed protection reads on through
 * such a word.
 */
function findSelfClosingObjectEnd(
    masked: string,
    verbEnd: number,
    pieceEnd: number,
    boundary: InstructionBoundary
): number {
    const endWord = OBJECT_END_WORD.exec(masked.slice(verbEnd, pieceEnd));
    const wordEnd = endWord === null ? pieceEnd : verbEnd + endWord.index;
    const object = masked.slice(verbEnd, wordEnd);
    const asides = Array.from(object.matchAll(ASIDE_MARK), (match) => match.index);
    const instructions = Array.from(object.matchAll(boundary.separators))
        .filter((match) => boundary.opensInstruction(masked.slice(verbEnd + match.index + match[0].length, pieceEnd)))
        .map((match) => match.index);
    const cuts = [...asides, ...instructions].filter((index) => holdsMember(object.slice(0, index)));
    return verbEnd + Math.min(object.length, ...cuts);
}

export const selfClosingProtection = {
    closesItself,
    opensProtect,
    findObjectEnd: findSelfClosingObjectEnd,
} as const;
