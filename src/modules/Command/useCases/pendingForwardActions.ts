const pendingForwardActions = new Set<Promise<void>>();

/** Tracks an in-flight forward action until settlement without retaining unhandled rejections. */
export function trackForwardAction<T>(promise: Promise<T>): Promise<T> {
    const tracked: Promise<void> = promise.then(
        () => {
            pendingForwardActions.delete(tracked);
        },
        () => {
            pendingForwardActions.delete(tracked);
        }
    );
    pendingForwardActions.add(tracked);
    return promise;
}

/**
 * Waits for all in-flight forward actions (including any chained immediately after)
 * to settle, or returns `undefined` synchronously when idle.
 */
export function waitForPendingForwardActions(): Promise<void> | undefined {
    if (pendingForwardActions.size === 0) {
        return undefined;
    }
    return Promise.allSettled([...pendingForwardActions]).then(waitForPendingForwardActions);
}
