import { getSectionRenameParts } from './getSectionRenameParts';
import { matchQuotedSectionName } from './matchQuotedSectionName';
import { parseExplicitSectionName } from './parseExplicitSectionName';
import { readSectionRange } from './readSectionRange';

/** Where a stated reason opens after a rename's section name, so the reason is never read as part of it. */
const RENAME_RATIONALE_BOUNDARY_PATTERN = /\s+(?=(?:because|since|so|for|which|when|where)\b)/iu;

function parseRenameNewName(rawName: string): string | null {
    const quoted = matchQuotedSectionName(rawName);
    if (quoted.matched) {
        return quoted.name;
    }
    if (RENAME_RATIONALE_BOUNDARY_PATTERN.test(rawName)) {
        return null;
    }
    return parseExplicitSectionName(rawName);
}

export function getSectionNewNameFromPrompt(promptText: string): string | null {
    const renameParts = getSectionRenameParts(promptText);
    if (renameParts !== null) {
        return parseRenameNewName(renameParts.newText);
    }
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
    return parseRenameNewName((replacement[1] ?? '').trim());
}
