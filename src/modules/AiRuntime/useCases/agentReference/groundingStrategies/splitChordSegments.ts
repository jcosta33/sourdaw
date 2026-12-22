import { SENTENCE_END } from './chordReaderParts';

/** Words that join two parts of a request. Every one starts a new segment, so none can hide a chord inside another command. */
const CONJUNCTIONS = String.raw`(?:and then|then|and|but|while|so|plus|also|after|before|with|for|or|instead of|except|unless|although|as well as)`;

/** Where a segment ends: a sentence end, a comma, a joining word or mark, a colon, a dash or a bracket. */
export const SEGMENT_SEPARATOR = new RegExp(
    [
        SENTENCE_END.source,
        String.raw`\s*[,，]\s*(?:${CONJUNCTIONS}\s+)?`,
        String.raw`\s+${CONJUNCTIONS}\s+`,
        String.raw`\s*[:()\[\]{}–—&|]\s*`,
        String.raw`\s+[-/]\s+`,
        String.raw`(?<=\p{L})/(?=\p{L})`,
    ].join('|'),
    'giu'
);

/** The text cut into its non-empty, trimmed segments. */
export function splitChordSegments(text: string): string[] {
    return text
        .split(SEGMENT_SEPARATOR)
        .map((segment) => segment.trim())
        .filter((segment) => segment.length > 0);
}
