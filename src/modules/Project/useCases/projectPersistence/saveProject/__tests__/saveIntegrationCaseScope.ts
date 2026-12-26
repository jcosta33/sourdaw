import { vi } from 'vitest';

export type CaseScope = {
    signal: AbortSignal;
    aborted: Promise<never>;
    throwIfAborted: () => void;
    onCancel: (cleanup: () => void) => void;
    track: <T>(promise: Promise<T>) => Promise<T>;
    wait: <T>(promise: Promise<T>) => Promise<T>;
};

type ActiveCase = {
    cancel: () => unknown[];
    drainCleanupErrors: () => unknown[];
    settled: Promise<void>;
};

function abortReason(signal: AbortSignal): Error {
    const reason: unknown = signal.reason;
    return reason instanceof Error ? reason : new Error('Test case cancelled during teardown');
}

function createAbortPromise(signal: AbortSignal): { promise: Promise<never>; detach: () => void } {
    if (signal.aborted) {
        const promise = Promise.reject(abortReason(signal));
        void promise.catch(() => undefined);
        return { promise, detach: () => undefined };
    }
    let rejectAbort: ((error: Error) => void) | undefined;
    const promise = new Promise<never>((_resolve, reject) => {
        rejectAbort = reject;
    });
    void promise.catch(() => undefined);
    const onAbort = (): void => {
        rejectAbort?.(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    return {
        promise,
        detach: () => signal.removeEventListener('abort', onAbort),
    };
}

function runCleanups(cleanups: Array<() => void>): unknown[] {
    const errors: unknown[] = [];
    for (const cleanup of cleanups.splice(0)) {
        try {
            cleanup();
        } catch (error) {
            // Run every registered cleanup even if an earlier one fails; caller surfaces collected errors.
            errors.push(error);
        }
    }
    return errors;
}

export function createIsolatedCaseRunner(): {
    runIsolatedCase: (body: (scope: CaseScope) => Promise<void>) => Promise<void>;
    settleActiveCase: (releaseFixtures: () => Promise<void> | void) => Promise<void>;
} {
    let activeCase: ActiveCase | null = null;

    const runIsolatedCase = (body: (scope: CaseScope) => Promise<void>): Promise<void> => {
        const controller = new AbortController();
        const abortHandle = createAbortPromise(controller.signal);
        const cleanups: Array<() => void> = [];
        const tracked = new Set<Promise<void>>();

        const cleanupErrors: unknown[] = [];
        const scope: CaseScope = {
            signal: controller.signal,
            aborted: abortHandle.promise,
            throwIfAborted: () => {
                if (controller.signal.aborted) {
                    throw abortReason(controller.signal);
                }
            },
            onCancel: (cleanup) => {
                if (controller.signal.aborted) {
                    cleanupErrors.push(...runCleanups([cleanup]));
                    return;
                }
                cleanups.push(cleanup);
            },
            track: <T>(promise: Promise<T>): Promise<T> => {
                const entry = promise.then(
                    () => {
                        tracked.delete(entry);
                        return undefined;
                    },
                    () => {
                        tracked.delete(entry);
                        return undefined;
                    }
                );
                tracked.add(entry);
                return promise;
            },
            wait: <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, abortHandle.promise]),
        };

        const cancel = (): unknown[] => {
            if (!controller.signal.aborted) {
                controller.abort(new Error('Test case cancelled during teardown'));
            }
            cleanupErrors.push(...runCleanups(cleanups));
            return cleanupErrors.splice(0);
        };

        const bodyDone = Promise.resolve().then(() => body(scope));
        const settled = bodyDone
            .then(
                () => undefined,
                () => undefined
            )
            .then(async () => {
                while (tracked.size > 0) {
                    await Promise.allSettled([...tracked]);
                }
                abortHandle.detach();
                return undefined;
            });

        activeCase = { cancel, drainCleanupErrors: () => cleanupErrors.splice(0), settled };
        return bodyDone;
    };

    const settleActiveCase = async (releaseFixtures: () => Promise<void> | void): Promise<void> => {
        vi.useRealTimers();
        const current = activeCase;
        activeCase = null;
        const errors = current?.cancel() ?? [];
        await releaseFixtures();
        await current?.settled;
        if (current) {
            errors.push(...current.drainCleanupErrors());
        }
        if (errors.length === 1) {
            throw errors[0];
        }
        if (errors.length > 1) {
            throw new AggregateError(errors, 'Test case cleanups failed during teardown');
        }
    };

    return { runIsolatedCase, settleActiveCase };
}

export async function awaitBeforeSettlement(
    event: Promise<void>,
    settled: Promise<unknown>,
    missedMessage: string,
    signal?: AbortSignal
): Promise<void> {
    const racers: Array<Promise<'event' | 'settled'>> = [
        event.then(() => 'event' as const),
        settled.then(
            () => 'settled' as const,
            () => 'settled' as const
        ),
    ];
    const abortHandle = signal ? createAbortPromise(signal) : null;
    if (abortHandle) {
        racers.push(abortHandle.promise);
    }
    try {
        const outcome = await Promise.race(racers);
        if (outcome === 'settled') {
            throw new Error(missedMessage);
        }
    } finally {
        abortHandle?.detach();
    }
}
