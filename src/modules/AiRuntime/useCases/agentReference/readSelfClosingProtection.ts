/**
 * The protection verbs that protect their object without a closing word ("protect the Vocals", "preserve the Keys and
 * lower Guitar"). The other protection verbs name an object that may be a plain noun ("hold the note", "maintain the
 * groove", "keep the hold time"), so they protect only once a closing word follows.
 */
const SELF_CLOSING_PROTECTION_VERB = String.raw`(?:protect|protecting|preserve|preserving)`;

const selfClosingVerbPattern = new RegExp(String.raw`^${SELF_CLOSING_PROTECTION_VERB}$`, 'iu');
/**
 * The words that open a clause of their own after the object of a self-closing protection: `while`, `whilst` and
 * `when`, `as` before a subject pronoun ("as you lower Guitar"), and `by` before an -ing word ("by lowering Guitar").
 * `as well as` is no such word: it joins members of the object.
 */
const SUBORDINATE_WORD = /\b(?:while|whilst|when|as\s+(?:you|we|I)|by\s+\w+ing)\b/iu;

/** Whether the verb that opens a protection protects its object with no closing word after it. */
function isSelfClosingVerb(verb: string): boolean {
    return selfClosingVerbPattern.test(verb);
}

/**
 * Where the object of a self-closing protection ends, from the end of its verb: at the end of its piece, or at the first
 * subordinate word above after the verb, which opens a clause the other readers read. The cut is this slot's alone,
 * never a general clause boundary, since a closed protection reads on through such a word.
 */
function findSelfClosingObjectEnd(masked: string, verbEnd: number, pieceEnd: number): number {
    const subordinate = SUBORDINATE_WORD.exec(masked.slice(verbEnd, pieceEnd));
    return subordinate === null ? pieceEnd : verbEnd + subordinate.index;
}

export const selfClosingProtection = {
    isVerb: isSelfClosingVerb,
    findObjectEnd: findSelfClosingObjectEnd,
} as const;
