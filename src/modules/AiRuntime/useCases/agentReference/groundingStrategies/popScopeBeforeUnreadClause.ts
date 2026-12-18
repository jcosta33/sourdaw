import { isStrictCourtesyClause } from '../isStrictCourtesyClause';

import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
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

/** Whether the clause names a project reference and states a figure, in any unit. */
function namesTrackBesideFigure(maskedClause: string): boolean {
    return maskedClause.includes(PROJECT_REFERENCE_MASK_GLYPH) && statesFigure(maskedClause);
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
 *   was.
 * - A clause that opens another action (`opensOtherAction`: "set Bass to 50%", read as a device parameter)
 *   withdraws it only when it names a track beside a figure in any unit, since that may state the track's level
 *   and no call of the list answers it; a mute, a tempo change or a pan with no named track leaves the list.
 */
export function popScopeBeforeUnreadClause(
    scopes: ActionPromptScope[],
    input: { clause: PromptClause; continuesScope: boolean; opensOtherAction: boolean }
): void {
    if (!followsPercentList(scopes.at(-1))) {
        return;
    }
    if (input.opensOtherAction) {
        if (namesTrackBesideFigure(input.clause.masked)) {
            scopes.pop();
        }
        return;
    }
    if (input.continuesScope) {
        if (!isStrictCourtesyClause(input.clause.masked)) {
            scopes.pop();
        }
        return;
    }
    if (statesFigure(input.clause.masked)) {
        scopes.pop();
    }
}
