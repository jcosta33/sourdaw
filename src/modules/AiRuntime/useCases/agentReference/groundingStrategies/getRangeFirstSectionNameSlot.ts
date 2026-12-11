import { stripSectionRangeLeadIn } from './stripSectionRangeLeadIn';

import type { SectionNameSlot } from './sectionNameSlot';

export const SECTION_REMOVAL_PATTERN = /^(?:remove|delete)\b/iu;

/** A leading section removal intent, never an add, create or rename. */
const LEADING_SECTION_REMOVAL_INTENT_PATTERN = new RegExp(
    `${SECTION_REMOVAL_PATTERN.source}(?:\\s+the)?\\s+section\\b`,
    'iu'
);

/**
 * The slot of a removal that opens on its beat range, in the one form the start gate admits:
 * the range, then the section intent, then the name. Null for any other clause.
 */
export function getRangeFirstSectionNameSlot(promptText: string): SectionNameSlot | null {
    const remainder = stripSectionRangeLeadIn(promptText);
    const intent = remainder === null ? null : LEADING_SECTION_REMOVAL_INTENT_PATTERN.exec(remainder);
    if (remainder === null || intent === null) {
        return null;
    }
    return {
        readsToClauseEnd: true,
        text: remainder.slice(intent[0].length).trim(),
    };
}
