const QUOTED_SECTION_NAME_PATTERN = /^(?:"([^"]*)"|'([^']*)'|“([^”]*)”|‘([^’]*)’)[.?!]*$/u;

type QuotedSectionNameMatch = { matched: true; name: string | null } | { matched: false };

export function matchQuotedSectionName(trimmed: string): QuotedSectionNameMatch {
    const quoted = QUOTED_SECTION_NAME_PATTERN.exec(trimmed);
    if (!quoted) {
        return { matched: false };
    }
    const quotedName = quoted[1] ?? quoted[2] ?? quoted[3] ?? quoted[4] ?? '';
    return { matched: true, name: quotedName.trim() || null };
}
