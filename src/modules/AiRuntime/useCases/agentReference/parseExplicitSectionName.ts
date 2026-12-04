/** The name inside a value that is one quotation whole, or undefined when the value is not quoted. */
function readQuotedName(value: string): string | undefined {
    const quoted = /^(?:"([^"]+)"|'([^']+)'|“([^”]+)”|‘([^’]+)’)$/u.exec(value);
    return quoted?.[1] ?? quoted?.[2] ?? quoted?.[3] ?? quoted?.[4];
}

/** A stated section name: a quoted name whole, or the text with trailing punctuation dropped; null for a choice. */
export function parseExplicitSectionName(value: string): string | null {
    const trimmed = value.trim();
    const quotedName = readQuotedName(trimmed);
    if (quotedName !== undefined) {
        return quotedName.trim() || null;
    }
    if (!trimmed || /\b(?:either|or)\b/iu.test(trimmed)) {
        return null;
    }
    return trimmed.replace(/[,:;.?!]+$/u, '').trim() || null;
}
