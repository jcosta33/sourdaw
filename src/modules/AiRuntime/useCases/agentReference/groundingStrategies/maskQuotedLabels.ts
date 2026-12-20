import { findQuotedLabelSpans } from './findQuotedLabelSpans';
import { isBlankedQuotedLabel } from './isBlankedQuotedLabel';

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
