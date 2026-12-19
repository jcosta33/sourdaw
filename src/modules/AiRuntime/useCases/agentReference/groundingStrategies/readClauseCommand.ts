import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type getPromptClauses } from './getPromptClauses';
import { isExplicitCommandClause } from './isExplicitCommandClause';
import { resolveClauseActionIntent } from './resolveClauseActionIntent';

/**
 * The command a clause opens, as the whole-request time-phrase guard reads it: its action, or null when no single
 * action resolves; undefined when it opens none.
 */
export function readClauseCommand(
    clause: ReturnType<typeof getPromptClauses>[number],
    catalog: ReturnType<typeof getExecutableAppActionGroundingCatalog>
): string | null | undefined {
    if (!isExplicitCommandClause(clause.masked, catalog)) {
        return undefined;
    }
    return resolveClauseActionIntent(clause.masked, catalog)?.actionType ?? null;
}
