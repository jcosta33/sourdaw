import { matchQuotedSectionName } from './matchQuotedSectionName';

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
