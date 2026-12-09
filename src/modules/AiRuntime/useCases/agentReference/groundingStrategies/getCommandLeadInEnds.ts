const BEAT_NUMBER = String.raw`[+-]?\d+(?:\.\d+)?`;

const RANGE_LEAD_IN = new RegExp(
    String.raw`^\s*from\s+beat\s+${BEAT_NUMBER}\s+(?:to|through)\s+beat\s+${BEAT_NUMBER}\s+(?=\S)`,
    'iu'
);

/** A stated beat range, whose "to" or "through" joins its beats and reports nothing. */
const BEAT_RANGE = new RegExp(
    String.raw`\bfrom\s+beat\s+${BEAT_NUMBER}\s+(?:to|through)\s+beat\s+${BEAT_NUMBER}\b`,
    'giu'
);

/** A subordinate clause of another command, read through that command's own verb. */
const SUBORDINATE_LEAD_IN = /^\s*(?:after|before|once|when|while)\s+(?:i|we)\s+\S+/iu;

/**
 * A word that turns the verb after it into one the subordinate clause reports, intends or negates
 * ("whether to remove", "I will remove", "don't remove"): an infinitive or complement marker, a subject,
 * a modal or auxiliary, or a negation.
 */
const REPORTING_WORD =
    /^(?:to|whether|if|that|i|we|you|they|he|she|will|would|shall|should|can|could|may|might|must|do|does|did|not|never|cannot)$|n['’]t$|['’](?:ll|d|m|re|ve)$/iu;

/**
 * Where the command a clause carries may start when the clause does not open on it: after a leading
 * range, or at a later word of a subordinate clause's object. The subordinate clause runs on through
 * its verb's object, and a command may start at any word of it, but never past a word that makes a
 * later verb one the clause itself reports, intends or negates. The caller keeps the first start that
 * reads as the command it expects.
 */
export function getCommandLeadInEnds(maskedText: string): number[] {
    const range = RANGE_LEAD_IN.exec(maskedText);
    if (range) {
        return [range[0].length];
    }
    const subordinate = SUBORDINATE_LEAD_IN.exec(maskedText);
    if (!subordinate) {
        return [];
    }
    const objectText = maskedText
        .slice(subordinate[0].length)
        .replaceAll(BEAT_RANGE, (beatRange) => ' '.repeat(beatRange.length));
    const starts: number[] = [];
    for (const word of objectText.matchAll(/\S+/gu)) {
        if (REPORTING_WORD.test(word[0])) {
            break;
        }
        starts.push(subordinate[0].length + word.index);
    }
    return starts;
}
