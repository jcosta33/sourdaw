import { type ActionHandler, type AppAction, type HandlerAfterCommit } from '#/utils/handlerContract';

export type BatchDescribedActions = {
    /** Acquire the description lease for the occurrence the batch is about to describe. */
    track: (action: AppAction, handler: ActionHandler) => void;
    /** Run every acquired lease release once, last acquired first. Idempotent. */
    releaseAll: () => void;
};

/**
 * Tracks the description leases a batch acquired so a rejection, cancellation,
 * refusal or execution never leaves a handler's describe-time runtime state
 * reserved for a described occurrence the batch is finished with.
 */
export function createBatchDescribedActions(): BatchDescribedActions {
    const releases: HandlerAfterCommit[] = [];

    return {
        track(action, handler) {
            const release = handler.leaseDescription?.(action);
            if (release) {
                releases.push(release);
            }
        },
        releaseAll() {
            const pending = releases.splice(0).reverse();
            for (const release of pending) {
                release();
            }
        },
    };
}
