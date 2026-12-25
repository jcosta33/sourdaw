import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { REFERENCE_PLACEHOLDER } from './findReferencedIntentPhrase';
import { readOpeningRawIndex } from './readOpeningRawIndex';
import { resolveClauseActionIntent } from './resolveClauseActionIntent';

const LEADING_CONNECTIVE = /^(?:(?:and then|then|and|also|now|next|ok|okay)\s+)+/iu;

/** The words of a command other than a chord add that the batch holds a call of, and where its phrase sits. */
export type PlannedCommandOpening = {
    /** The action type the opening resolved to. */
    actionType: string;
    /** The segment after its leading connectives, which `index` indexes into. */
    text: string;
    /** The intent phrase that resolved the command. */
    phrase: string;
    /** Where the phrase opens in `text`, as an offset into `text` itself (not into its normalized form). */
    index: number;
    /** Where the project reference a referenced level phrase acts on sits in `text`. */
    referenceSlot?: { start: number; end: number };
};

/**
 * The opening of a segment that is the words of a command other than a chord add, when the batch holds
 * a call of that very command, or null. A segment resolving to a command the batch does not hold is
 * owned by nothing.
 */
export function readPlannedCommandOpening(
    segment: string,
    plannedActionNames: readonly string[]
): PlannedCommandOpening | null {
    const text = segment.replace(LEADING_CONNECTIVE, '');
    const intent = resolveClauseActionIntent(text, getExecutableAppActionGroundingCatalog());
    if (intent === null || intent.actionType === 'addChordEvent' || !plannedActionNames.includes(intent.actionType)) {
        return null;
    }
    const index = readOpeningRawIndex(text, intent.index);
    if (index === null) {
        return null;
    }
    let openingIndex = index;
    if (intent.referenceSlot !== undefined && intent.phrase.trimStart().startsWith(REFERENCE_PLACEHOLDER)) {
        openingIndex = Math.min(index, intent.referenceSlot.start);
    }
    const opening: PlannedCommandOpening = {
        actionType: intent.actionType,
        text,
        phrase: intent.phrase,
        index: openingIndex,
    };
    if (intent.referenceSlot !== undefined) {
        opening.referenceSlot = intent.referenceSlot;
    }
    return opening;
}
