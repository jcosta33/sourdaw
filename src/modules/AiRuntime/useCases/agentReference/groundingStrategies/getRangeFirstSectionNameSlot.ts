import { stripSectionRangeLeadIn } from './stripSectionRangeLeadIn';

import type { SectionNameSlot } from './sectionNameSlot';

export const NAMES_EXISTING_SECTION_PATTERN = /^(?:remove|delete|rename)\b/iu;

/** A leading section intent of a command that names an existing section, never an add or create. */
const LEADING_EXISTING_SECTION_INTENT_PATTERN = new RegExp(
    `${NAMES_EXISTING_SECTION_PATTERN.source}(?:\\s+the)?\\s+section\\b`,
    'iu'
);

/**
 * The slot of a removal or rename that opens on its beat range, in the one form the start gate admits:
 * the range, then the section intent, then the name. Null for any other clause.
 */
export function getRangeFirstSectionNameSlot(promptText: string): SectionNameSlot | null {
    const remainder = stripSectionRangeLeadIn(promptText);
    const intent = remainder === null ? null : LEADING_EXISTING_SECTION_INTENT_PATTERN.exec(remainder);
    if (remainder === null || intent === null) {
        return null;
    }
    return {
        holdsNewName: /^rename/iu.test(intent[0]),
        readsToClauseEnd: true,
        text: remainder.slice(intent[0].length).trim(),
    };
}
