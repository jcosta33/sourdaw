import { opensStraightQuote } from '../../../transformers/promptParser/wordInitialElision';

const QUOTED_LABEL = /"[^"]*"|'[^']*'|“[^”]*”|‘[^’]*’/gu;

type QuotedLabelSpan = { start: number; end: number };

/**
 * Where each quoted label stands in the text, quotation marks included. A straight single quote that opens no
 * quotation (an apostrophe or an elision) is no label.
 */
export function findQuotedLabelSpans(text: string): QuotedLabelSpan[] {
    const pattern = new RegExp(QUOTED_LABEL);
    const spans: QuotedLabelSpan[] = [];
    let match = pattern.exec(text);
    while (match !== null) {
        if (match[0][0] === "'" && !opensStraightQuote(text, match.index)) {
            pattern.lastIndex = match.index + 1;
        } else {
            spans.push({ start: match.index, end: match.index + match[0].length });
        }
        match = pattern.exec(text);
    }
    return spans;
}
