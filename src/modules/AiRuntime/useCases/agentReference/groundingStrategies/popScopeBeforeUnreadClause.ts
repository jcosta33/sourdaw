import { isStrictCourtesyClause } from '../isStrictCourtesyClause';

import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { type ActionPromptScope, type PromptClause } from './promptScope';

/**
 * Whether the scope states a percent figure: any Unicode decimal digit, then a percent sign (`%`, `％`, `٪`)
 * or the word "percent" or "per cent". The reading paths take fewer forms, so this only widens what is refused.
 */
function statesPercent(scope: ActionPromptScope): boolean {
    return /\p{Nd}\s*(?:[%％٪]|per\s*cent)/iu.test(scope.masked);
}

/** Whether the clause states a figure: any Unicode decimal digit in its masked text. */
function statesFigure(maskedClause: string): boolean {
    return /\p{Nd}/u.test(maskedClause);
}

/**
 * Whether the clause names a track whole and states a figure, in any unit. A device or other object it
 * names ("Reverb to 30%") is no track, so its figure states no track's level.
 */
function namesTrackBesideFigure(clause: PromptClause, tracks: readonly { id: string; name: string }[]): boolean {
    return statesFigure(clause.masked) && getNamedReferenceSpans(clause.text, tracks).length > 0;
}

/**
 * Withdraws the last scope when an unread clause after its percent list may state a level of its own: the
 * list is ambiguous, so a read list refuses before it and grounds no call. The caller reaches here only
 * for a clause that opens no action of this kind and continues nothing, so no reader owns it ("and Bass
 * please", "50% on the guitars", "everything else to 50%").
 *
 * - A percent head that took in no continuation grounds alone, so any clause after it, on any of the paths
 *   below, withdraws it only when it names a track whole beside a figure: that clause may state
 *   another track's level no call answers. Clauses that name no such track leave the head
 *   ("thanks a lot", "and mute Drums", "set tempo to 120", "solo Bass").
 *
 * The rules below hold for a scope that took in a continuation, a list.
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
    input: {
        clause: PromptClause;
        continuesScope: boolean;
        opensOtherAction: boolean;
        tracks: readonly { id: string; name: string }[];
    }
): void {
    const last = scopes.at(-1);
    if (last === undefined || !statesPercent(last)) {
        return;
    }
    if (last.continuationStarts === undefined) {
        if (namesTrackBesideFigure(input.clause, input.tracks)) {
            scopes.pop();
        }
        return;
    }
    if (input.opensOtherAction) {
        if (namesTrackBesideFigure(input.clause, input.tracks)) {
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
