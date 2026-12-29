import { type PendingAppActionConfirmation } from '../../stores/pendingActionConfirmationStore';

/** The actions and labels the included commands came from, by their position in the replaced proposal. */
export function selectIncludedReproposalPlan(
    confirmation: PendingAppActionConfirmation,
    originalCommandIds: readonly string[],
    includedOriginalCommandIds: readonly string[]
) {
    // `compilePendingActionCommandEnvelopes` emits one command per planned action in order, so
    // an original command's position is its action's position in the proposal being replaced.
    const includedCommandIds = new Set(includedOriginalCommandIds);
    const includedActionIndexes = originalCommandIds.flatMap((commandId, index) =>
        includedCommandIds.has(commandId) ? [index] : []
    );
    return {
        includedActionIndexes,
        actions: includedActionIndexes.flatMap((index) => {
            const action = confirmation.actions[index];
            return action ? [action] : [];
        }),
        actionLabels: includedActionIndexes.flatMap((index) => {
            const label = confirmation.actionLabels[index];
            return label === undefined ? [] : [label];
        }),
    };
}
