import { SEGMENT_SEPARATOR } from './splitChordSegmentSpans';

/**
 * What the segment split throws away: the text of every separator it cuts at, trimmed and lowercased, in
 * order. A separator can be a word ("or", "unless", "instead of") that changes what the segments beside it
 * mean, so a reader that judges the segments alone reads it through this list.
 */
export function readChordSegmentSeparators(text: string): string[] {
    return Array.from(text.matchAll(SEGMENT_SEPARATOR), (separator) => separator[0].trim().toLowerCase());
}
