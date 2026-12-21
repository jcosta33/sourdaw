const ONLY_MASKED_PROJECT_REFERENCES = /^(?:□+|clip□*)(?:\s+(?:□+|clip□*))*$/u;

/** Whether masking blanks a quoted label: one holding nothing, or only masked project references, stays as written. */
export function isBlankedQuotedLabel(label: string): boolean {
    const innerLabel = label.slice(1, -1).trim();
    return innerLabel.length > 0 && !ONLY_MASKED_PROJECT_REFERENCES.test(innerLabel);
}
