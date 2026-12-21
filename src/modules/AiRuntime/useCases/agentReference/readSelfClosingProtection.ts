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

/** The track-state verbs that open an instruction of their own after the object of a self-closing protection. */
const TRACK_STATE_VERB = /\b(?:mute|unmute|solo|unsolo|arm|disarm|pan)\b/giu;

/** The joiner words and punctuation that lead from the object to a track-state verb and belong to neither. */
const TRAILING_JOINER = /(?:[\s,]+(?:and|then))*[\s,]*$/iu;

/** Whether a verb at `start`..`end` of the masked text opens an instruction that takes an object. */
type OpensInstruction = (masked: string, start: number, end: number) => boolean;

/** The start of the first track-state verb after `verbEnd` that opens an instruction with an object, else `pieceEnd`. */
function findTrackStateCut(masked: string, verbEnd: number, pieceEnd: number, opens: OpensInstruction): number {
    const text = masked.slice(0, pieceEnd);
    for (const match of text.slice(verbEnd).matchAll(TRACK_STATE_VERB)) {
        const start = verbEnd + match.index;
        if (opens(masked, start, start + match[0].length)) {
            return start;
        }
    }
    return pieceEnd;
}

/**
 * Where the object of a self-closing protection ends, from the end of its verb: at the end of its piece, at the first
 * subordinate word above after the verb, which opens a clause the other readers read, or before a track-state verb
 * that opens an instruction with an object (`opens`, the slot reader's own reading), together with the joiner leading
 * to it. The earliest cut wins. The cut is this slot's alone, never a general clause boundary, since a closed
 * protection reads on through such a word.
 */
function findSelfClosingObjectEnd(masked: string, verbEnd: number, pieceEnd: number, opens: OpensInstruction): number {
    const subordinate = SUBORDINATE_WORD.exec(masked.slice(verbEnd, pieceEnd));
    const subordinateEnd = subordinate === null ? pieceEnd : verbEnd + subordinate.index;
    const verbStart = findTrackStateCut(masked, verbEnd, subordinateEnd, opens);
    if (verbStart === subordinateEnd) {
        return subordinateEnd;
    }
    const joiner = TRAILING_JOINER.exec(masked.slice(verbEnd, verbStart));
    return Math.max(verbEnd, verbStart - (joiner?.[0].length ?? 0));
}

export const selfClosingProtection = {
    isVerb: isSelfClosingVerb,
    findObjectEnd: findSelfClosingObjectEnd,
} as const;
