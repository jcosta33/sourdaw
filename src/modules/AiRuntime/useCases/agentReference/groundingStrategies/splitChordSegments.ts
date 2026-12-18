import { SENTENCE_END } from './chordReaderParts';

const CONJUNCTIONS = String.raw`(?:and then|then|and|but|while|so|plus|also)`;

/** Where a segment ends: a sentence end, a comma, a conjunction, a colon, a dash or a bracket. */
const SEGMENT_SEPARATOR = new RegExp(
    [
        SENTENCE_END.source,
        String.raw`\s*,\s*(?:${CONJUNCTIONS}\s+)?`,
        String.raw`\s+${CONJUNCTIONS}\s+`,
        String.raw`\s*[:()\[\]{}–—]\s*`,
        String.raw`\s+-\s+`,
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
