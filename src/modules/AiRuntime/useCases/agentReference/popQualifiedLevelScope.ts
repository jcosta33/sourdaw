import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';

import { type PromptClause } from './groundingStrategies/promptScope';
import { levelClauseQualifier } from './groundingStrategies/readsAsLevelClause';

/**
 * Pops the last level scope off the caller's `scopes` list when the clause cut off right after it
 * qualifies it ("in the chorus", "only for now"). That scope is the whole of what the request grounds
 * only when nothing says where, when or whether the level applies, so a qualifier the splitter cut off
 * leaves the level unread and the request asks.
 */
export function popQualifiedLevelScope(input: {
    actionName: string;
    catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>;
    clause: PromptClause;
    context: ProjectContext;
    follows: boolean;
    previous: object | undefined;
    scopes: object[];
}): void {
    const { actionName, catalog, clause, context } = input;
    const entry = catalog.find((candidate) => candidate.actionType === actionName);
    const qualifies =
        input.follows &&
        input.previous !== undefined &&
        actionName === 'setTrackGain' &&
        entry !== undefined &&
        levelClauseQualifier.states({ clause, context, entry });
    if (qualifies) {
        input.scopes.pop();
    }
}
