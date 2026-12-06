import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';

import { findInlineLevelRange } from './groundingStrategies/findInlineLevelRange';
import { type PromptClause } from './groundingStrategies/promptScope';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

/** Records a trailing inline range phrase when a `setTrackGain` clause fails level reading because of it. */
export function recordInlineLevelRange(
    ranges: string[],
    input: {
        actionName: string;
        catalog: GroundingCatalog;
        clause: PromptClause;
        context: ProjectContext;
    }
): void {
    const inlineRange = findInlineLevelRange({
        actionName: input.actionName,
        clause: input.clause,
        context: input.context,
        entry: input.catalog.find((candidate) => candidate.actionType === input.actionName),
    });
    if (inlineRange !== null) {
        ranges.push(inlineRange);
    }
}
