import { readSectionRange } from './readSectionRange';

const QUOTED_SECTION_NAME_PATTERN = /^(?:"([^"]*)"|'([^']*)'|“([^”]*)”|‘([^’]*)’)[.?!]*$/u;

/** Where a stated reason opens after a rename's section name, so the reason is never read as part of it. */
const RENAME_RATIONALE_BOUNDARY_PATTERN = /\s+(?=(?:because|since|so|for|which|when|where)\b)/iu;

type QuotedSectionNameMatch = { matched: true; name: string | null } | { matched: false };

function matchQuotedSectionName(trimmed: string): QuotedSectionNameMatch {
    const quoted = QUOTED_SECTION_NAME_PATTERN.exec(trimmed);
    if (!quoted) {
        return { matched: false };
    }
    const quotedName = quoted[1] ?? quoted[2] ?? quoted[3] ?? quoted[4] ?? '';
    return { matched: true, name: quotedName.trim() || null };
}

export function parseExplicitSectionName(value: string): string | null {
    const trimmed = value.trim();
    const quoted = matchQuotedSectionName(trimmed);
    if (quoted.matched) {
        return quoted.name;
    }
    if (!trimmed || /\b(?:either|or)\b/iu.test(trimmed)) {
        return null;
    }
    return trimmed.replace(/[,:;.?!]+$/u, '').trim() || null;
}

export function getSectionNewNameFromPrompt(promptText: string): string | null {
    if (!/\brename(?:\s+the)?\s+section\b/iu.test(promptText)) {
        return null;
    }
    const range = readSectionRange(promptText);
    if (!range) {
        return null;
    }
    const suffix = promptText.slice(range.endIndex);
    const replacement = /^\s+(?:to|as)\s+(.+?)\s*$/iu.exec(suffix);
    if (!replacement) {
        return null;
    }
    const rawName = (replacement[1] ?? '').trim();
    const quoted = matchQuotedSectionName(rawName);
    if (quoted.matched) {
        return quoted.name;
    }
    if (RENAME_RATIONALE_BOUNDARY_PATTERN.test(rawName)) {
        return null;
    }
    return parseExplicitSectionName(rawName);
}
