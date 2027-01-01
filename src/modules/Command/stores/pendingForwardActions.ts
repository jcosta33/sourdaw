const pendingForwardActions = new Set<Promise<void>>();

/** Registers an in-flight forward commit token and returns an idempotent releaser. */
export function beginPendingForwardAction(): () => void {
    const { promise: token, resolve } = Promise.withResolvers<void>();
    pendingForwardActions.add(token);
    let released = false;
    return () => {
        if (released) {
            return;
        }
        released = true;
        pendingForwardActions.delete(token);
        resolve();
    };
}

/** Tracks an in-flight forward action until settlement without retaining unhandled rejections. */
export function trackForwardAction<TResult>(promise: Promise<TResult>): Promise<TResult> {
    const release = beginPendingForwardAction();
    void promise.then(release, release);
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
