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

/** One trimmed segment in both masked and raw text, along with its start offset in the parent text. */
export type ChordSegmentPair = { masked: string; raw: string; start: number };

/** The text cut into its non-empty, trimmed segments. */
export function splitChordSegments(text: string): string[] {
    return text
        .split(SEGMENT_SEPARATOR)
        .map((segment) => segment.trim())
        .filter((segment) => segment.length > 0);
}

/**
 * The masked and raw texts sliced by identical `SEGMENT_SEPARATOR` spans, keeping each segment's start
 * offset. Both strings must share equal length so every character offset lines up.
 */
export function splitChordSegmentPairs(masked: string, raw: string): ChordSegmentPair[] {
    if (masked.length !== raw.length) {
        throw new Error(`Chord segment texts must share equal length (got ${masked.length} vs ${raw.length})`);
    }
    const pairs: ChordSegmentPair[] = [];
    let cursor = 0;
    for (const separator of masked.matchAll(SEGMENT_SEPARATOR)) {
        const segment = masked.slice(cursor, separator.index);
        const leading = segment.length - segment.trimStart().length;
        const trailing = segment.length - segment.trimEnd().length;
        if (segment.trim().length > 0) {
            const start = cursor + leading;
            const end = separator.index - trailing;
            pairs.push({ masked: masked.slice(start, end), raw: raw.slice(start, end), start });
        }
        cursor = separator.index + separator[0].length;
    }
    const tail = masked.slice(cursor);
    if (tail.trim().length > 0) {
        const start = cursor + (tail.length - tail.trimStart().length);
        const end = masked.length - (tail.length - tail.trimEnd().length);
        pairs.push({ masked: masked.slice(start, end), raw: raw.slice(start, end), start });
    }
    return pairs;
}
