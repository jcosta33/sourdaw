import { matchQuotedSectionName } from './matchQuotedSectionName';
import { parseExplicitSectionName } from './parseExplicitSectionName';
import { readSectionRange } from './readSectionRange';

/** Where a stated reason opens after a rename's section name, so the reason is never read as part of it. */
const RENAME_RATIONALE_BOUNDARY_PATTERN = /\s+(?=(?:because|since|so|for|which|when|where)\b)/iu;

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
