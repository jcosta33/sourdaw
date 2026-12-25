import {
    type getExecutableAppActionGroundingCatalog,
    type getExecutableAppActionGroundingRules,
} from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';

import { forbidsDeviceBypass } from './forbidsDeviceBypass';
import { getCancellationCues } from './groundingStrategies/getCancellationCues';
import { getNearestIntentAction } from './groundingStrategies/getNearestIntentAction';
import { getPromptClauses } from './groundingStrategies/getPromptClauses';
import { getReferencedCancellationAction } from './groundingStrategies/getReferencedCancellationAction';
import { getRetractionCues } from './groundingStrategies/getRetractionCues';
import { isNegatedIntent } from './groundingStrategies/isNegatedIntent';
import { maskObjectNames } from './groundingStrategies/maskObjectNames';
import { normalizePromptText } from './groundingStrategies/normalizePromptText';
import { refinementCourtesy } from './refinementCourtesy';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;
type GroundingRules = NonNullable<ReturnType<typeof getExecutableAppActionGroundingRules>>;

/**
 * Whether the request refuses to let its whole text stand in as this action's scope.
 *
 * A whole-prompt scope claims the request as a whole delegated this command, so a withdrawal the
 * request did not hand to some other planned action lands on it, and so does a clause phrasing this
 * command's own intent negatively. Both are vocabulary about this work, which is what the creative
 * route may not paper over; a withdrawal aimed at a different planned action leaves it standing.
 */
export function refusesCreativeWholePromptScope(input: {
    actionName: string;
    assertedArguments?: Record<string, unknown>;
    catalog: GroundingCatalog;
    context: ProjectContext;
    groundingRules: GroundingRules;
    plannedActionNames: readonly string[];
    prompt: string;
    statedNames: readonly string[];
}): boolean {
    const searchableText = maskObjectNames(input.prompt, input.context, input.statedNames).toLocaleLowerCase();
    const explicitCues = getCancellationCues(searchableText);
    const withdrawsThisAction = explicitCues.some((cue) => {
        const referencedAction = getReferencedCancellationAction(cue, input.catalog);
        const cancelledAction =
            referencedAction ??
            getNearestIntentAction(searchableText, input.catalog, cue.index, input.plannedActionNames);
        return cancelledAction === null || cancelledAction === input.actionName;
    });
    if (withdrawsThisAction) {
        return true;
    }
    const trailingCorrectionWithdrawsThisAction = getRetractionCues(searchableText)
        .slice(explicitCues.length)
        .some((cue) => {
            const afterCue = normalizePromptText(searchableText.slice(cue.index + cue.text.length));
            if (afterCue.length > 0 && !refinementCourtesy.strict.has(afterCue)) {
                return false;
            }
            const cancelledAction = getNearestIntentAction(
                searchableText,
                input.catalog,
                cue.index,
                input.plannedActionNames
            );
            return cancelledAction === null || cancelledAction === input.actionName;
        });
    if (trailingCorrectionWithdrawsThisAction) {
        return true;
    }
    if (
        input.actionName === 'bypassDevice' &&
        forbidsDeviceBypass({
            assertedArguments: input.assertedArguments,
            context: input.context,
            prompt: input.prompt,
            searchableText,
        })
    ) {
        return true;
    }
    return getPromptClauses(input.prompt, input.prompt).some((clause) =>
        input.groundingRules.intentPhrases.some((phrase) => isNegatedIntent(clause.masked, phrase))
    );
}
