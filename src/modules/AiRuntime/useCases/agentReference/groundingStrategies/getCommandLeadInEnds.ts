const BEAT_NUMBER = String.raw`[+-]?\d+(?:\.\d+)?`;

const RANGE_LEAD_IN = new RegExp(
    String.raw`^\s*from\s+beat\s+${BEAT_NUMBER}\s+(?:to|through)\s+beat\s+${BEAT_NUMBER}\s+(?=\S)`,
    'iu'
);

/** A subordinate clause of another command, read through that command's own verb. */
const SUBORDINATE_LEAD_IN = /^\s*(?:after|before|once|when|while)\s+(?:i|we)\s+\S+/iu;

/**
 * Where the command a clause carries may start when the clause does not open on it: after a leading
 * range, or at any later word after a subordinate clause's verb. The caller keeps the first start
 * that reads as the command it expects.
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
    const wordStarts = [...maskedText.slice(subordinate[0].length).matchAll(/\s+(?=\S)/gu)];
    return wordStarts.map((match) => subordinate[0].length + match.index + match[0].length);
}
