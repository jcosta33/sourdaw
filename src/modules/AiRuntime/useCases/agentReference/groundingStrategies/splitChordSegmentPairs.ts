import { SEGMENT_SEPARATOR } from './splitChordSegments';

/** One trimmed segment in both masked and raw text, along with its start offset in the parent text. */
export type ChordSegmentPair = { masked: string; raw: string; start: number };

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
