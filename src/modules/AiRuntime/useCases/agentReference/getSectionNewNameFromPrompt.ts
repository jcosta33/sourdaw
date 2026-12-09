import { parseExplicitSectionName } from './parseExplicitSectionName';
import { type SectionCommandReading } from './readSectionNameSlots';
import { readSectionRequestSlots } from './readSectionRequestSlots';

/** The new name a rename-section request states after "to" or "as", without a trailing reason. */
export function getSectionNewNameFromPrompt(promptText: string, reading: SectionCommandReading): string | null {
    if (!/\brename(?:\s+the)?\s+section\b/iu.test(promptText)) {
        return null;
    }
    const rawName = readSectionRequestSlots(promptText, reading)?.newNameText;
    if (rawName === null || rawName === undefined) {
        return null;
    }
    const rationale = /\s+(?=(?:because|since|so|for|which|when|where)\b)/iu.exec(rawName);
    return parseExplicitSectionName(rawName.slice(0, rationale?.index ?? rawName.length));
}
