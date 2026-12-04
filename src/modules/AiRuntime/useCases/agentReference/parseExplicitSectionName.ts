/** A stated section name: a quoted name whole, or the text with trailing punctuation dropped; null for a choice. */
export function parseExplicitSectionName(value: string): string | null {
    const trimmed = value.trim();
    const quoted = /^(?:"([^"]+)"|'([^']+)'|“([^”]+)”|‘([^’]+)’)$/u.exec(trimmed);
    const quotedName = quoted?.[1] ?? quoted?.[2] ?? quoted?.[3] ?? quoted?.[4];
    if (quotedName !== undefined) {
        return quotedName.trim() || null;
    }
    if (!trimmed || /\b(?:either|or)\b/iu.test(trimmed)) {
        return null;
    }
    return trimmed.replace(/[,:;.?!]+$/u, '').trim() || null;
}
