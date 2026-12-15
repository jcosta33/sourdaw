/** Blanks each quoted label in a glue request, keeping a label that holds only masked clip references. */
export function maskGlueQuotedLabels(text: string): string {
    const quotePattern = /"[^"]*"|“[^”]*”|‘[^’]*’|(?<![\p{L}\p{N}])'[^'\n]*'(?![\p{L}\p{N}])/gu;
    return text.replaceAll(quotePattern, (label) => {
        const innerLabel = label.slice(1, -1).trim();
        const containsOnlyMaskedProjectReferences = /^(?:□+|clip□*)(?:\s+(?:□+|clip□*))*$/u.test(innerLabel);
        if (innerLabel.length === 0 || containsOnlyMaskedProjectReferences) {
            return label;
        }
        return `${label.slice(0, 1)}${' '.repeat(label.length - 2)}${label.slice(-1)}`;
    });
}
