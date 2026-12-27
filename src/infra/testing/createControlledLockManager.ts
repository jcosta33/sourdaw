type PendingLock = {
    mode: LockMode;
    callback: LockGrantedCallback<unknown>;
};

type ActiveLockState = {
    exclusive: boolean;
    sharedCount: number;
};

export type ControlledLockManager = {
    locks: Pick<LockManager, 'request'>;
    requestedNames: string[];
    /** Resolves when the next request (for `name`, when given) arrives; requests made earlier never count. */
    nextRequest: (name?: string) => Promise<void>;
};

export function createControlledLockManager(): ControlledLockManager {
    const activeStates = new Map<string, ActiveLockState>();
    const queues = new Map<string, PendingLock[]>();
    const requestedNames: string[] = [];
    const requestWaiters: { name: string | undefined; resolve: () => void }[] = [];

    const getActiveState = (name: string): ActiveLockState => {
        const existing = activeStates.get(name);
        if (existing) {
            return existing;
        }
        const created: ActiveLockState = { exclusive: false, sharedCount: 0 };
        activeStates.set(name, created);
        return created;
    };

    const nextRequest = (name?: string): Promise<void> => {
        const { promise, resolve } = Promise.withResolvers<void>();
        requestWaiters.push({ name, resolve });
        return promise;
    };

    const notifyRequested = (name: string): void => {
        const waiting = requestWaiters.splice(0);
        for (const waiter of waiting) {
            if (waiter.name === undefined || waiter.name === name) {
                waiter.resolve();
                continue;
            }
            requestWaiters.push(waiter);
        }
    };

    const drain = (name: string): void => {
        const queue = queues.get(name);
        if (!queue || queue.length === 0) {
            return;
        }
        const state = getActiveState(name);
        while (queue.length > 0) {
            const next = queue[0]!;
            if (next.mode === 'exclusive') {
                if (state.exclusive || state.sharedCount > 0) {
                    return;
                }
                queue.shift();
                state.exclusive = true;
                // A granted request gets a lock, a refused `ifAvailable` request gets
                // `null` — the platform's only signal of which happened, and the one a
                // liveness probe reads to tell "nobody holds this" from "I waited".
                void Promise.resolve(next.callback({ name, mode: 'exclusive' })).finally(() => {
                    state.exclusive = false;
                    drain(name);
                });
                return;
            }
            // Strict FIFO: a shared request only checks the active exclusive holder
            // here because any earlier queued exclusive request is still at queue[0].
            if (state.exclusive) {
                return;
            }
            queue.shift();
            state.sharedCount += 1;
            void Promise.resolve(next.callback({ name, mode: 'shared' })).finally(() => {
                state.sharedCount -= 1;
                drain(name);
            });
        }
    };

    const isGrantableNow = (name: string, mode: LockMode): boolean => {
        if ((queues.get(name)?.length ?? 0) > 0) {
            return false;
        }
        const state = activeStates.get(name);
        if (!state) {
            return true;
        }
        if (mode === 'exclusive') {
            return !state.exclusive && state.sharedCount === 0;
        }
        return !state.exclusive;
    };

    class ControlledLockManagerImpl implements Pick<LockManager, 'request'> {
        request<TResult>(name: string, callback: LockGrantedCallback<TResult>): Promise<Awaited<TResult>>;
        request<TResult>(
            name: string,
            options: LockOptions,
            callback: LockGrantedCallback<TResult>
        ): Promise<Awaited<TResult>>;
        request<TResult>(
            name: string,
            optionsOrCallback: LockOptions | LockGrantedCallback<TResult>,
            suppliedCallback?: LockGrantedCallback<TResult>
        ): Promise<Awaited<TResult>> {
            const options = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback;
            const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : suppliedCallback;
            if (!callback) {
                return Promise.reject(new TypeError('Lock callback is required'));
            }
            const rawMode: unknown = options.mode ?? 'exclusive';
            if (rawMode !== 'exclusive' && rawMode !== 'shared') {
                return Promise.reject(
                    new Error(`Controlled lock manager does not support lock mode: ${String(rawMode)}`)
                );
            }
            const mode: LockMode = rawMode;
            requestedNames.push(name);
            notifyRequested(name);
            if (options.ifAvailable === true && !isGrantableNow(name, mode)) {
                // Not queued, deliberately: `ifAvailable` either takes the lock
                // now or reports that it could not, and a caller that ends up
                // waiting has learned nothing about the holder.
                try {
                    return Promise.resolve(callback(null));
                } catch (error) {
                    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
                }
            }
            return new Promise<Awaited<TResult>>((resolve, reject) => {
                const queue = queues.get(name) ?? [];
                queues.set(name, queue);
                queue.push({
                    mode,
                    callback: (lock) => {
                        try {
                            return Promise.resolve(callback(lock)).then(resolve, reject);
                        } catch (error) {
                            reject(error instanceof Error ? error : new Error(String(error)));
                            return Promise.resolve(undefined);
                        }
                    },
                });
                drain(name);
            });
        }
    }

    return { locks: new ControlledLockManagerImpl(), requestedNames, nextRequest };
}
