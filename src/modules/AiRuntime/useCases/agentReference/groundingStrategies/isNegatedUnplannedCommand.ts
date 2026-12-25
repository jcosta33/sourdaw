import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { hasChordVocabulary } from './hasChordVocabulary';
import { hasMaskedQuotation } from './hasMaskedQuotation';
import { hasOnlyOwnedWords } from './hasOnlyOwnedWords';
import { hasUnreadMark } from './hasUnreadMark';
import { type PlannedCommandOpening } from './readPlannedCommandOpening';
import { readOpeningRawIndex } from './readOpeningRawIndex';
import { resolveClauseActionIntent } from './resolveClauseActionIntent';
import { withoutFigureMarks } from './withoutFigureMarks';

const NEGATED_COMMAND_PREFIX = /^(?:(?:please|just|and|then)\s+)*(?:do\s+not|don['’]t|never)\s+/iu;
const REFERRING_WORD = /\b(?:it|them|those|that|this)\b/iu;

/**
 * Whether a masked segment is a negated command for an action not present in the planned batch,
 * containing no chord vocabulary, quotation, unread mark, or referring word.
 */
export function isNegatedUnplannedCommand(segment: string, plannedActionNames: readonly string[]): boolean {
    const trimmed = segment.trim();
    const prefix = NEGATED_COMMAND_PREFIX.exec(trimmed);
    if (prefix === null) {
        return false;
    }
    const remainder = trimmed.slice(prefix[0].length);
    if (
        hasMaskedQuotation(remainder) ||
        hasUnreadMark(withoutFigureMarks(remainder)) ||
        hasChordVocabulary(remainder) ||
        REFERRING_WORD.test(remainder)
    ) {
        return false;
    }
    const intent = resolveClauseActionIntent(remainder, getExecutableAppActionGroundingCatalog());
    if (intent === null || intent.actionType === 'addChordEvent' || plannedActionNames.includes(intent.actionType)) {
        return false;
    }
    const index = readOpeningRawIndex(remainder, intent.index);
    if (index === null) {
        return false;
    }
    const opening: PlannedCommandOpening = {
        actionType: intent.actionType,
        text: remainder,
        phrase: intent.phrase,
        index,
    };
    if (intent.referenceSlot !== undefined) {
        opening.referenceSlot = intent.referenceSlot;
    }
    return hasOnlyOwnedWords(opening);
}
