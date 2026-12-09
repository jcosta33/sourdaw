/** The text with each quoted label, quotes included, blanked to spaces, so every offset stays where it was. */
export function blankQuotedLabels(text: string): string {
    return text.replaceAll(/"[^"]*"|'[^']*'|“[^”]*”|‘[^’]*’/gu, (quotedLabel) => ' '.repeat(quotedLabel.length));
}
