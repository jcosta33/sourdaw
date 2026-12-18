/** The text with every quoted label replaced by spaces of the same length, so no reader finds a word inside one. */
export function blankQuotedLabels(text: string): string {
    return text.replaceAll(/"[^"]*"|'[^']*'|“[^”]*”|‘[^’]*’/gu, (quotedLabel) => ' '.repeat(quotedLabel.length));
}
