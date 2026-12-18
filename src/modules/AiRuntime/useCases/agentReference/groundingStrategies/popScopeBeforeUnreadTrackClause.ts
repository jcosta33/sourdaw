import { type ProjectContext } from '../../../models/ProjectContext';

import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { type ActionPromptScope, type PromptClause } from './promptScope';

/**
 * Whether the clause names a track whole and sits right after a scope that took in a percent
 * continuation. No reader owns the clause (the caller reaches here only for a clause that opens no action
 * and continues nothing), so it may state that track's level in words no reader understands ("and Bass
 * please", "Bass 50%", "-3 dB on Bass"), or be a bare name that a reader could give the figure before it.
 * Either way the list's ownership is unclear, so the caller refuses the scope rather than drop the clause
 * silently.
 */
function namesTrackAfterPercentList(
    clause: PromptClause,
    previousScope: ActionPromptScope | undefined,
    context: ProjectContext
): boolean {
    if (previousScope?.continuationStarts === undefined || !/\d\s*%/u.test(previousScope.masked)) {
        return false;
    }
    return getNamedReferenceSpans(clause.text, context.tracks).length > 0;
}

/**
 * Withdraws the last scope when the clause after its percent list names a track and nothing reads it
 * ("60% on Drums and Bass please" may give Bass a level): the list is ambiguous, so it grounds no call.
 * A clause that names no track (a courtesy tail) leaves the list as it was.
 */
export function popScopeBeforeUnreadTrackClause(
    scopes: ActionPromptScope[],
    input: { clause: PromptClause; context: ProjectContext; continuesScope: boolean }
): void {
    if (input.continuesScope && namesTrackAfterPercentList(input.clause, scopes.at(-1), input.context)) {
        scopes.pop();
    }
}
