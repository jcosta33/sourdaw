import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';

import { type PromptClause } from './groundingStrategies/promptScope';
import { levelClauseQualifier } from './groundingStrategies/readsAsLevelClause';

/**
 * Whether a clause that follows a level scope and was cut off right after it qualifies that scope ("in
 * the chorus", "only for now"). That scope is the whole of what the request grounds only when nothing
 * says where, when or whether the level applies, so a qualifier the splitter cut off leaves the level
 * unread and the request asks.
 */
export function levelScopeIsQualified(input: {
    actionName: string;
    catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>;
    clause: PromptClause;
    context: ProjectContext;
    follows: boolean;
}): boolean {
    const { actionName, catalog, clause, context } = input;
    const entry = catalog.find((candidate) => candidate.actionType === actionName);
    return (
        input.follows &&
        actionName === 'setTrackGain' &&
        entry !== undefined &&
        levelClauseQualifier.states({ clause, context, entry })
    );
}
