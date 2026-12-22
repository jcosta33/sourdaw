import { CONNECTIVE_WORDS } from './protectionObjectForms';

/**
 * The protection verbs that protect their object without a closing word ("protect the Vocals", "preserve the Keys and
 * lower Guitar"). The other protection verbs name an object that may be a plain noun ("hold the note", "maintain the
 * groove", "keep the hold time"), so they protect only once a closing word follows.
 */
const SELF_CLOSING_PROTECTION_VERB = String.raw`(?:protect|protecting|preserve|preserving)`;

const selfClosingVerbPattern = new RegExp(String.raw`^${SELF_CLOSING_PROTECTION_VERB}$`, 'iu');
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

/** Whether the verb that opens a protection protects its object with no closing word after it. */
function isSelfClosingVerb(verb: string): boolean {
    return selfClosingVerbPattern.test(verb);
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
    isVerb: isSelfClosingVerb,
    findObjectEnd: findSelfClosingObjectEnd,
} as const;
