import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { getCancellationCues } from './getCancellationCues';
import { getNearestIntentAction } from './getNearestIntentAction';
import { getPromptClauses } from './getPromptClauses';
import { getReferencedCancellationAction } from './getReferencedCancellationAction';
import { getRetractionCues } from './getRetractionCues';
import { resolveClauseActionIntent } from './resolveClauseActionIntent';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

function hasActionReplacementAfter(
    searchableText: string,
    afterIndex: number,
    actionName: string,
    catalog: GroundingCatalog
): boolean {
    const tail = searchableText.slice(afterIndex);
    return getPromptClauses(tail, tail).some(
        (clause) => resolveClauseActionIntent(clause.masked, catalog, actionName)?.actionType === actionName
    );
}

export function hasTrailingIntentCancellation(
    text: string,
    actionName: string,
    catalog: GroundingCatalog,
    plannedActionNames: readonly string[]
): boolean {
    const searchableText = text.toLocaleLowerCase();
    const explicitCues = getCancellationCues(searchableText);
    if (
        explicitCues.some((cue) => {
            const referencedAction = getReferencedCancellationAction(cue, catalog);
            const cancelledAction =
                referencedAction ?? getNearestIntentAction(searchableText, catalog, cue.index, plannedActionNames);
            return cancelledAction === actionName;
        })
    ) {
        return true;
    }
    const correctionCues = getRetractionCues(searchableText).slice(explicitCues.length);
    return correctionCues.some(
        (cue) =>
            getNearestIntentAction(searchableText, catalog, cue.index, plannedActionNames) === actionName &&
            !hasActionReplacementAfter(searchableText, cue.index + cue.text.length, actionName, catalog)
    );
}
