import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';

import { getPromptClauses } from './groundingStrategies/getPromptClauses';
import { maskProjectReferences } from './groundingStrategies/maskProjectReferences';
import { maskQuotedLabels } from './groundingStrategies/maskQuotedLabels';
import { readCutOffRemark } from './groundingStrategies/readCutOffRemark';
import { statesLevelRange } from './groundingStrategies/statesLevelRange';

const UNGROUNDED_REASON = 'Provider action is not grounded in the user request';

/**
 * Why a provider call has no scope in the request. A track level change stands for the whole song, so
 * when a clause cut off after the level states a range ("in the chorus", "over 4 bars") the reason
 * quotes that clause and says what would work; every other refusal keeps the generic reason.
 */
export function readUngroundedReason(input: {
    actionName: string;
    catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>;
    context: ProjectContext;
    prompt: string;
}): string {
    const { actionName, catalog, context, prompt } = input;
    const entry = catalog.find((candidate) => candidate.actionType === actionName);
    if (actionName !== 'setTrackGain' || entry === undefined) {
        return UNGROUNDED_REASON;
    }
    const maskedPrompt = maskQuotedLabels(maskProjectReferences(prompt, context));
    const qualifier = getPromptClauses(prompt, maskedPrompt)
        .slice(1)
        .find((clause) => readCutOffRemark(clause) === 'other' && statesLevelRange({ clause, context, entry }));
    if (qualifier === undefined) {
        return UNGROUNDED_REASON;
    }
    return `${actionName} changes the level for the whole song; "${qualifier.text.trim()}" limits it to part of the song. Drop that range, or ask for volume automation over that section.`;
}
