import { isStrictCourtesyClause } from '../isStrictCourtesyClause';

import { type ActionPromptScope, type PromptClause } from './promptScope';

/**
 * Whether the scope took in a percent continuation, so its list states a level for more than one track.
 */
function followsPercentList(previousScope: ActionPromptScope | undefined): boolean {
    return previousScope?.continuationStarts !== undefined && /\d\s*%/u.test(previousScope.masked);
}

/** Whether the clause states a figure: a digit anywhere in its masked text. */
function statesFigure(maskedClause: string): boolean {
    return /\d/u.test(maskedClause);
}

/**
 * Withdraws the last scope when an unread clause after its percent list may state a level of its own: the
 * list is ambiguous, so a read list refuses before it and grounds no call. The caller reaches here only
 * for a clause that opens no action of this kind and continues nothing, so no reader owns it ("and Bass
 * please", "50% on the guitars", "everything else to 50%").
 *
 * - A clause directly after the list (`continuesScope`) withdraws it unless it is strict courtesy
 *   ("please", "thanks"), which states no level.
 * - A clause after an intervening action clause ("mute Keys, 50% on the guitars") no longer continues the
 *   list, so only a clause that states a figure withdraws it; "mute Bass, looks good" leaves the list as it
 *   was. When that action clause itself states a figure ("pan Bass 30% left, Keys 20% right"), the figure
 *   clause after it may continue that other action rather than state a level, so the list stays read.
 */
export function popScopeBeforeUnreadClause(
    scopes: ActionPromptScope[],
    input: { clause: PromptClause; continuesScope: boolean; latestOtherActionClause: PromptClause | undefined }
): void {
    if (!followsPercentList(scopes.at(-1))) {
        return;
    }
    if (input.continuesScope) {
        if (!isStrictCourtesyClause(input.clause.masked)) {
            scopes.pop();
        }
        return;
    }
    const otherActionStatesFigure =
        input.latestOtherActionClause !== undefined && statesFigure(input.latestOtherActionClause.masked);
    if (statesFigure(input.clause.masked) && !otherActionStatesFigure) {
        scopes.pop();
    }
}
