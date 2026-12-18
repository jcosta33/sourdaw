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

/** A trimmed segment and where it sits in the text it was cut from. */
export type ChordSegmentSpan = { text: string; start: number; end: number };

/** The trimmed segment between two offsets of the text, or none when only whitespace lies there. */
function cutSegment(text: string, from: number, to: number): ChordSegmentSpan[] {
    const piece = text.slice(from, to);
    const trimmed = piece.trim();
    if (trimmed.length === 0) {
        return [];
    }
    const start = from + piece.indexOf(trimmed);
    return [{ text: trimmed, start, end: start + trimmed.length }];
}

/** The text cut into its non-empty, trimmed segments, each with its span in the text. */
export function splitChordSegmentSpans(text: string): ChordSegmentSpan[] {
    const spans: ChordSegmentSpan[] = [];
    let from = 0;
    for (const separator of text.matchAll(SEGMENT_SEPARATOR)) {
        spans.push(...cutSegment(text, from, separator.index));
        from = separator.index + separator[0].length;
    }
    spans.push(...cutSegment(text, from, text.length));
    return spans;
}
