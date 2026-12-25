import { readSectionRange } from './readSectionRange';
import { splitSectionRenameTail } from './splitSectionRenameTail';
import { stripSectionRangeLeadIn } from './stripSectionRangeLeadIn';

const SECTION_RENAME_INTENT_PATTERN = /\brename(?:\s+the)?\s+section\b/iu;
const LEADING_SECTION_RENAME_INTENT_PATTERN = /^rename(?:\s+the)?\s+section\b/iu;

type SectionRenameParts = {
    oldSlotText: string;
    newText: string;
};

function getRangeFirstRenameParts(promptText: string): SectionRenameParts | null {
    const remainder = stripSectionRangeLeadIn(promptText);
    const leadingIntent = remainder === null ? null : LEADING_SECTION_RENAME_INTENT_PATTERN.exec(remainder);
    if (remainder === null || leadingIntent === null) {
        return null;
    }

    const split = splitSectionRenameTail(remainder.slice(leadingIntent[0].length));
    return split === null ? null : { oldSlotText: split.oldText, newText: split.newText };
}

function getNamedAfterRangeRenameParts(promptText: string): SectionRenameParts | null {
    const intent = SECTION_RENAME_INTENT_PATTERN.exec(promptText);
    const range = readSectionRange(promptText);
    if (!intent || !range || range.endIndex <= intent.index) {
        return null;
    }

    const intentEnd = intent.index + intent[0].length;
    if (promptText.slice(intentEnd, range.startIndex).trim().length > 0) {
        return null;
    }

    const label = /^\s+((?:named|called)\s+)(.+)$/iu.exec(promptText.slice(range.endIndex));
    const labelPrefix = label?.[1];
    const labelBody = label?.[2];
    if (labelPrefix === undefined || labelBody === undefined) {
        return null;
    }

    const split = splitSectionRenameTail(labelBody);
    if (split === null) {
        return null;
    }

    return {
        oldSlotText: `${labelPrefix.trim()} ${split.oldText}`,
        newText: split.newText,
    };
}

/**
 * Extracts the old-section slot text and replacement text for a range-first or named-after-range section rename.
 * Returns null for main's between form and for any malformed, truncated, or multi-separator tail.
 */
export function getSectionRenameParts(promptText: string): SectionRenameParts | null {
    return getRangeFirstRenameParts(promptText) ?? getNamedAfterRangeRenameParts(promptText);
}
