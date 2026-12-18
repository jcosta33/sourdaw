import { isStrictCourtesyClause } from '../isStrictCourtesyClause';

import { type ActionPromptScope, type PromptClause } from './promptScope';

/**
 * Whether the clause sits right after a scope that took in a percent continuation. No reader owns it (the
 * caller reaches here only for a clause that opens no action and continues nothing), so it may state a
 * level for a track, a group or the rest of the mix in words no reader understands ("and Bass please",
 * "50% on the guitars", "everything else to 50%"). Only strict courtesy ("please", "thanks") states none.
 */
function followsPercentList(previousScope: ActionPromptScope | undefined): boolean {
    return previousScope?.continuationStarts !== undefined && /\d\s*%/u.test(previousScope.masked);
}

/**
 * Withdraws the last scope when the clause after its percent list is unread and is not strict courtesy
 * ("60% on Drums, 50% on the guitars" may give other tracks a level): the list is ambiguous, so a read list
 * refuses before any unread clause, and grounds no call.
 */
export function popScopeBeforeUnreadClause(
    scopes: ActionPromptScope[],
    input: { clause: PromptClause; continuesScope: boolean }
): void {
    if (input.continuesScope && followsPercentList(scopes.at(-1)) && !isStrictCourtesyClause(input.clause.masked)) {
        scopes.pop();
    }
}
