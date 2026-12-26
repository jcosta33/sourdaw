import { findQuotedLabelSpans } from './findQuotedLabelSpans';

/** The text with every quoted label replaced by spaces of the same length, so no reader finds a word inside one. */
export function blankQuotedLabels(text: string): string {
    const spans = findQuotedLabelSpans(text);
    if (spans.length === 0) {
        return text;
    }

    let result = '';
    let cursor = 0;
    for (const span of spans) {
        result += text.slice(cursor, span.start) + ' '.repeat(span.end - span.start);
        cursor = span.end;
    }
    return result + text.slice(cursor);
}
