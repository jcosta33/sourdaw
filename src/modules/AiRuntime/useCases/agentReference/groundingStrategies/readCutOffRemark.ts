import { protectionSlots } from '../readProtectionSlots';
import { refinementProtectionForms } from '../refinementProtectionForms';
import { refinementRequestReading } from '../refinementRequestReading';

import { getRetractionCues } from './getRetractionCues';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { normalizePromptText } from './normalizePromptText';
import { type PromptClause } from './promptScope';
import { restoreStandaloneRetractionCues } from './restoreStandaloneRetractionCues';
import { SECTION_RANGE_PREPOSITIONS } from './sectionRangePrepositions';
import { withoutEnclosedNames } from './withoutEnclosedNames';

const RANGE_PREPOSITION_START = new RegExp(`^\\s*(?:${SECTION_RANGE_PREPOSITIONS.join('|')})\\b`, 'iu');

function readsExplicitProtection(masked: string): boolean {
    return protectionSlots.read(masked).some((slot) => {
        if (slot.lead !== null) {
            return true;
        }
        const target = masked.slice(slot.start, slot.end);
        if (RANGE_PREPOSITION_START.test(target)) {
            return false;
        }
        return (
            target.includes(PROJECT_REFERENCE_MASK_GLYPH) ||
            refinementProtectionForms.readsRestOfMix(normalizePromptText(target))
        );
    });
}

/**
 * What a clause the splitter cut off after a level clause says about that level before its words are read
 * for a qualifier: a retraction ("forget that", "no wait") withdraws it, an exception or a protection ("but
 * not in the Bridge", "leave Snare alone") belongs to the protection readers, and any other clause is read on.
 */
export function readCutOffRemark(clause: PromptClause): 'retracts' | 'excepts' | 'other' {
    const maskedForCues = restoreStandaloneRetractionCues(clause.text, withoutEnclosedNames(clause.masked));
    if (getRetractionCues(maskedForCues.toLocaleLowerCase()).length > 0) {
        return 'retracts';
    }
    return refinementRequestReading.statesNegation(clause) || readsExplicitProtection(clause.masked)
        ? 'excepts'
        : 'other';
}
