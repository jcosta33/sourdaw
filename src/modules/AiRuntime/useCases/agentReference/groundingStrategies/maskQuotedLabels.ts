import { opensStraightQuote } from '../../../transformers/promptParser/wordInitialElision';

const QUOTED_LABEL = /"[^"]*"|'[^']*'|“[^”]*”|‘[^’]*’/gu;

const ONLY_MASKED_PROJECT_REFERENCES = /^(?:□+|clip□*)(?:\s+(?:□+|clip□*))*$/u;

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

/** Whether masking blanks a quoted label: one holding nothing, or only masked project references, stays as written. */
export function isBlankedQuotedLabel(label: string): boolean {
    const innerLabel = label.slice(1, -1).trim();
    return innerLabel.length > 0 && !ONLY_MASKED_PROJECT_REFERENCES.test(innerLabel);
}

function maskLabel(label: string): string {
    if (!isBlankedQuotedLabel(label)) {
        return label;
    }
    const closingQuote = label.at(-1)!;
    return `${label[0]!}${' '.repeat(label.length - 2)}${closingQuote}`;
}

export function maskQuotedLabels(text: string): string {
    let masked = '';
    let copiedUpTo = 0;
    for (const { start, end } of findQuotedLabelSpans(text)) {
        masked += text.slice(copiedUpTo, start) + maskLabel(text.slice(start, end));
        copiedUpTo = end;
    }
    return masked + text.slice(copiedUpTo);
}
