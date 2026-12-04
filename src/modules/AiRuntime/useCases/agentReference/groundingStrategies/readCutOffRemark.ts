import { refinementActionWords } from '../refinementActionWords';
import { refinementRequestReading } from '../refinementRequestReading';

import { getRetractionCues } from './getRetractionCues';
import { normalizePromptText } from './normalizePromptText';
import { type PromptClause } from './promptScope';

/**
 * What a clause the splitter cut off after a level clause says about that level before its words are read
 * for a qualifier: a retraction ("forget that", "no wait") withdraws it, an exception or a protection ("but
 * not in the Bridge", "leave Snare alone") belongs to the protection readers, and any other clause is read on.
 */
export function readCutOffRemark(clause: PromptClause): 'retracts' | 'excepts' | 'other' {
    if (getRetractionCues(clause.masked.toLocaleLowerCase()).length > 0) {
        return 'retracts';
    }
    const protects = refinementActionWords.protectionClosingWords.test(normalizePromptText(clause.masked));
    return refinementRequestReading.statesNegation(clause) || protects ? 'excepts' : 'other';
}
