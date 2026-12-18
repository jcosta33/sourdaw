import { splitChordSegmentSpans } from './splitChordSegmentSpans';

/** The text cut into its non-empty, trimmed segments. */
export function splitChordSegments(text: string): string[] {
    return splitChordSegmentSpans(text).map((segment) => segment.text);
}
