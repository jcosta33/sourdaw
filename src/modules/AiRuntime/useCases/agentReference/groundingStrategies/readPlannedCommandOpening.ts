import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { resolveClauseActionIntent } from './resolveClauseActionIntent';

const LEADING_CONNECTIVE = /^(?:(?:and then|then|and|also|now|next|ok|okay)\s+)+/iu;

/** The words of a command other than a chord add that the batch holds a call of, and where its phrase sits. */
export type PlannedCommandOpening = {
    /** The segment after its leading connectives, which `index` indexes into. */
    text: string;
    /** The intent phrase that resolved the command. */
    phrase: string;
    /** Where the phrase opens in `text`. */
    index: number;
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
    return { text, phrase: intent.phrase, index: intent.index };
}
