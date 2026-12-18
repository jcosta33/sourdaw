import { isStrictCourtesyClause } from '../isStrictCourtesyClause';

import { getNamedReferenceSpans } from './getNamedReferenceSpans';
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
 *   was. A figure clause that names whole a track another action's call in the batch targets ("pan Bass 30%
 *   left, Keys 20% right" beside a pan on Keys) may continue that action rather than state a level, so the
 *   list stays read; any other figure clause states a level of its own and withdraws it.
 */
export function popScopeBeforeUnreadClause(
    scopes: ActionPromptScope[],
    input: {
        clause: PromptClause;
        continuesScope: boolean;
        otherActionTrackIds: ReadonlySet<string>;
        tracks: readonly { id: string; name: string }[];
    }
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
    if (statesFigure(input.clause.masked) && !namesOtherActionTrack(input)) {
        scopes.pop();
    }
}

/** Whether the clause names whole a track that a call of another action in the batch targets. */
function namesOtherActionTrack(input: {
    clause: PromptClause;
    otherActionTrackIds: ReadonlySet<string>;
    tracks: readonly { id: string; name: string }[];
}): boolean {
    return getNamedReferenceSpans(input.clause.text, input.tracks).some((span) =>
        input.otherActionTrackIds.has(span.id)
    );
}
