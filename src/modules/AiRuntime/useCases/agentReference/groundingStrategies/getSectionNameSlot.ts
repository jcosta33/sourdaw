import { getRangeFirstSectionNameSlot, SECTION_REMOVAL_PATTERN } from './getRangeFirstSectionNameSlot';
import { getSectionRenameParts } from './getSectionRenameParts';
import { readSectionRange } from './readSectionRange';

import type { SectionNameSlot } from './sectionNameSlot';

const SECTION_INTENT_PATTERN = /\b(?:add|create|remove|delete|rename)(?:\s+the|\s+a)?\s+section\b/iu;

/**
 * The text that names the section the command's own section intent acts on, read beside its beat range:
 * between the intent and the range, or, when the range comes first, after the intent; or, when the
 * intent leaves the first empty, a removal's "named" or "called" label after the range. Null when the clause holds
 * no intent or range, or the range overlaps the intent.
 */
export function getSectionNameSlot(promptText: string): SectionNameSlot | null {
    const rangeFirstSlot = getRangeFirstSectionNameSlot(promptText);
    if (rangeFirstSlot !== null) {
        return rangeFirstSlot;
    }
    const renameParts = getSectionRenameParts(promptText);
    if (renameParts !== null) {
        return { readsToClauseEnd: true, text: renameParts.oldSlotText };
    }
    const intent = SECTION_INTENT_PATTERN.exec(promptText);
    const range = readSectionRange(promptText);
    if (!intent || !range || range.endIndex <= intent.index) {
        return null;
    }
    const intentEnd = intent.index + intent[0].length;
    const between = promptText.slice(intentEnd, range.startIndex).trim();
    if (between.length > 0) {
        return { readsToClauseEnd: false, text: between };
    }
    if (!SECTION_REMOVAL_PATTERN.test(intent[0])) {
        return { readsToClauseEnd: false, text: '' };
    }
    const label = /^\s+((?:named|called)\s+.+)$/iu.exec(promptText.slice(range.endIndex));
    return {
        readsToClauseEnd: label !== null,
        text: label?.[1]?.trim() ?? '',
    };
}
