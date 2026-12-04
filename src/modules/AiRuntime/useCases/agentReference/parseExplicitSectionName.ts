/** A stated section name: a quoted name whole, or the text with trailing punctuation dropped; null for a choice. */
export function parseExplicitSectionName(value: string): string | null {
    const trimmed = value.trim();
    const quoted = /^(?:"([^"]+)"|'([^']+)'|“([^”]+)”|‘([^’]+)’)$/u.exec(trimmed);
    // Exactly one alternative's group captured; the unmatched groups join as empty text.
    const quotedName = quoted?.slice(1).join('');
    if (quotedName !== undefined) {
        return quotedName.trim() || null;
    }
    if (!trimmed || /\b(?:either|or)\b/iu.test(trimmed)) {
        return null;
    }
    return trimmed.replace(/[,:;.?!]+$/u, '').trim() || null;
}
