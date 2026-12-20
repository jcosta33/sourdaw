import {
    type getExecutableAppActionGroundingCatalog,
    type getExecutableAppActionGroundingRules,
} from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { type ActionPromptScope } from './promptScope';
import { readActionClause } from './readActionClause';

type GroundingValueRule = NonNullable<ReturnType<typeof getExecutableAppActionGroundingRules>>['valueRules'][number];

type ActionClauseSource = {
    prompt: string;
    valueRules: readonly GroundingValueRule[];
    catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>;
    context: ProjectContext;
};

/** Whether a value rule reads its value from what the action's own clause states: a count of bars. */
function readsActionClause(valueRule: GroundingValueRule): boolean {
    return valueRule.kind === 'number-if-present' && valueRule.unit === 'bar-count';
}

/** The scope with what its action's own clause states, for an action whose values are read from it. */
export function withActionClause<Scope extends ActionPromptScope>(
    scope: Scope,
    { prompt, valueRules, catalog, context }: ActionClauseSource
): Scope {
    if (!valueRules.some(readsActionClause)) {
        return scope;
    }
    return { ...scope, actionClause: readActionClause({ prompt, actionScope: scope, catalog, context }) };
}
