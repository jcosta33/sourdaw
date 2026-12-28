import type { ActionHandler, AppAction } from '#/utils/handlerContract';

type PendingDescribedAction = {
    readonly action: AppAction;
    readonly handler: ActionHandler;
};

export type BatchDescribedActions = {
    /** Record that the batch is about to call this handler's `describe` for this action. */
    track: (action: AppAction, handler: ActionHandler) => void;
    /** The action's execution attempt now owns the reservation. */
    markAttempted: (action: AppAction) => void;
    /** Release the reservations of described actions this batch never attempted. Idempotent. */
    releaseUnattempted: () => void;
};

/**
 * Tracks the actions a batch described so a rejection, cancellation or earlier
 * failure never leaves a handler's describe-time runtime state reserved for an
 * action whose execution will never take it.
 */
export function createBatchDescribedActions(): BatchDescribedActions {
    const pending = new Map<AppAction, PendingDescribedAction>();

    return {
        track(action, handler) {
            if (handler.releaseDescribed) {
                pending.set(action, { action, handler });
            }
        },
        markAttempted(action) {
            pending.delete(action);
        },
        releaseUnattempted() {
            const entries = [...pending.values()];
            pending.clear();
            for (const { action, handler } of entries) {
                handler.releaseDescribed?.(action);
            }
        },
    };
}
