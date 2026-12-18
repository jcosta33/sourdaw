import { type ProjectContext } from '../../../models/ProjectContext';
import { UNANSWERED_LEVEL_MARKER } from '../readUngroundedReason';

import { countLevelFigures } from './countLevelFigures';
import { countReferenceSlots } from './countReferenceSlots';
import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { isWithdrawalLatched } from './isWithdrawalLatched';
import { type WithdrawalLatch } from './latchWithdrawalBeforeUnreadClause';
import { type ActionPromptScope } from './promptScope';
import { statesPercentLevel } from './statesPercentLevel';

/**
 * The first track a percent fader scope names that none of the action's calls sets, when some call does set
 * another track a percent scope names: the batch is partly grounded, and the track left out is dropped
 * silently. A batch no call of which sets a named track is refused by the rules that read its targets.
 */
function findUnansweredPercentTrack(
    scopes: readonly ActionPromptScope[],
    input: {
        actionName: string;
        context: Pick<ProjectContext, 'tracks'>;
        sameActionAssertedArguments: readonly Readonly<Record<string, unknown>>[];
    }
): string | undefined {
    const answeredIds = new Set(input.sameActionAssertedArguments.flatMap((args) => Object.values(args)));
    // A scope names more tracks than it states levels when a name only qualifies it ("without touching Keys").
    const namedIds = scopes
        .filter((scope) => statesPercentLevel(scope, input.actionName))
        .flatMap((scope) => {
            const spans = getNamedReferenceSpans(scope.text, input.context.tracks);
            return spans.length <= countLevelFigures(scope.masked) ? spans.map((span) => span.id) : [];
        });
    if (!namedIds.some((id) => answeredIds.has(id))) {
        return undefined;
    }
    const unansweredId = namedIds.find((id) => !answeredIds.has(id));
    return input.context.tracks.find((track) => track.id === unansweredId)?.name;
}

/**
 * Drops every scope when no call of the action can ground against them, so every call of the action is refused.
 *
 * - A clause latched a withdrawal: the request states a level no call answers, so a scope a later clause opened
 *   never grounds beside it.
 * - A percent fader scope names a track no call of the action sets: the request states a level that gets no call,
 *   so a stray call for another track must not ground the rest, which would silently drop that level. The reason
 *   names the track, carried in `ranges` for the refusal to read. A decibel scope is read as it always was.
 */
export function clearWithdrawnScopes(
    scopes: ActionPromptScope[],
    input: {
        actionName: string;
        context: Pick<ProjectContext, 'tracks'>;
        latch: WithdrawalLatch;
        /** Why the scopes were dropped, read by the refusal. */
        ranges: string[];
        sameActionAssertedArguments: readonly Readonly<Record<string, unknown>>[];
    }
): void {
    if (isWithdrawalLatched(scopes, input.latch)) {
        scopes.length = 0;
        return;
    }
    // A scope count that differs from the call count is refused already, by the slot rule.
    if (countReferenceSlots(scopes, input.actionName) !== input.sameActionAssertedArguments.length) {
        return;
    }
    const unansweredTrack = findUnansweredPercentTrack(scopes, input);
    if (unansweredTrack !== undefined) {
        input.ranges.push(`${UNANSWERED_LEVEL_MARKER}${unansweredTrack}`);
        scopes.length = 0;
    }
}
