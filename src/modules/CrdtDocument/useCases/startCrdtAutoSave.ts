/**
 * Debounced incremental CRDT persistence plus project-load durability recovery.
 * The returned stop function owns every subscription and timer in this lifecycle.
 */

import { logger } from '#/infra/logger/appLogger';

import { automergeRepository } from '../repositories/automergeRepository';
import { type AutoSaveFailureReason, autoSaveHealthStore } from '../stores/autoSaveHealthStore';
import { crdtAutoSavePendingStore } from '../stores/crdtAutoSavePendingStore';

import { compactProject } from './compactProject';
import { persistCrdtProject } from './persistCrdtProject';

const DEBOUNCE_MS = 2_000;
const INITIAL_DURABILITY_RETRY_MS = 250;
const MAX_DURABILITY_RETRY_MS = 30_000;
const INITIAL_INCREMENTAL_RETRY_MS = 250;
const MAX_INCREMENTAL_RETRY_MS = 30_000;
const FAILURE_NOTICE_THRESHOLD = 4;
/**
 * Upper bound on persistence lag while edits keep arriving. The plain
 * debounce re-arms on every change, so a continuous edit gesture (long
 * clip/automation drag) would defer persistence indefinitely — an unbounded
 * in-memory-only window against crash/close (audit F1). Once a burst has
 * been debouncing for this long, the persist fires at the cap instead of
 * now+DEBOUNCE.
 */
const MAX_WAIT_MS = 10_000;

let activeGeneration = 0;

function isQuotaError(error: unknown): boolean {
    const visited = new Set<unknown>();
    let current: unknown = error;
    while (current !== null && current !== undefined && typeof current === 'object' && !visited.has(current)) {
        visited.add(current);
        if (
            'name' in current &&
            (current.name === 'QuotaExceededError' || current.name === 'NS_ERROR_DOM_QUOTA_REACHED')
        ) {
            return true;
        }
        current = 'cause' in current ? current.cause : undefined;
    }
    return false;
}

function classifyAutoSaveFailureReason(error: unknown): AutoSaveFailureReason {
    return isQuotaError(error) ? 'quota' : 'storage';
}

function extractFailureMessage(error: unknown): string {
    if (error !== null && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
        const trimmed = error.message.trim();
        if (trimmed.length > 0) {
            return trimmed;
        }
    }
    if (typeof error === 'string') {
        const trimmed = error.trim();
        if (trimmed.length > 0) {
            return trimmed;
        }
    }
    return 'Background save failed';
}

export function startCrdtAutoSave(): () => void {
    const generation = ++activeGeneration;
    let incrementalTimer: ReturnType<typeof setTimeout> | null = null;
    let incrementalRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let incrementalPersistRunning = false;
    let incrementalPersistQueued = false;
    let incrementalRetryMs = INITIAL_INCREMENTAL_RETRY_MS;
    let durabilityTimer: ReturnType<typeof setTimeout> | null = null;
    let durabilityAttemptRunning = false;
    let durabilityRetryMs = INITIAL_DURABILITY_RETRY_MS;
    let burstStartMs: number | null = null;
    let consecutiveFailures = 0;
    let failingSinceMs: number | null = null;
    let stopped = false;

    function isStopped(): boolean {
        return stopped;
    }

    function syncPendingState(): void {
        if (generation !== activeGeneration) {
            return;
        }
        const pending =
            !isStopped() &&
            (incrementalTimer !== null ||
                incrementalRetryTimer !== null ||
                incrementalPersistRunning ||
                incrementalPersistQueued ||
                durabilityTimer !== null ||
                durabilityAttemptRunning);
        if (crdtAutoSavePendingStore.value !== pending) {
            crdtAutoSavePendingStore.set(pending);
        }
    }

    function resetHealthStoreIfNeeded(): void {
        if (autoSaveHealthStore.value?.status !== 'healthy') {
            autoSaveHealthStore.set({ status: 'healthy' });
        }
    }

    function recordSuccess(): void {
        if (isStopped()) {
            return;
        }
        consecutiveFailures = 0;
        failingSinceMs = null;
        resetHealthStoreIfNeeded();
    }

    function recordFailure(error: unknown): void {
        if (isStopped()) {
            return;
        }
        consecutiveFailures++;
        if (failingSinceMs === null) {
            failingSinceMs = Date.now();
        }
        if (consecutiveFailures >= FAILURE_NOTICE_THRESHOLD) {
            autoSaveHealthStore.set({
                status: 'failing',
                consecutiveFailures,
                failingSinceMs,
                reason: classifyAutoSaveFailureReason(error),
                errorMessage: extractFailureMessage(error),
            });
        }
    }

    resetHealthStoreIfNeeded();

    function scheduleDurabilityAttempt(delay: number): void {
        if (isStopped() || durabilityTimer !== null) {
            return;
        }
        durabilityTimer = setTimeout(() => {
            durabilityTimer = null;
            void establishProjectDurability();
            syncPendingState();
        }, delay);
        syncPendingState();
    }

    async function attemptDurabilityCompact(onFailure: (error: unknown) => void): Promise<boolean> {
        try {
            await compactProject();
            if (!isStopped()) {
                recordSuccess();
                durabilityRetryMs = INITIAL_DURABILITY_RETRY_MS;
            }
            return true;
        } catch (error) {
            onFailure(error);
            return isStopped();
        }
    }

    async function establishProjectDurability(): Promise<void> {
        if (isStopped() || durabilityAttemptRunning) {
            return;
        }
        durabilityAttemptRunning = true;
        syncPendingState();
        let retryRequired = false;
        try {
            const firstCompleted = await attemptDurabilityCompact((error) => {
                logger.warn('[CrdtAutoSave] Full project persist failed; retrying immediately:', error);
            });
            if (firstCompleted) {
                return;
            }

            const recoveryCompleted = await attemptDurabilityCompact((error) => {
                logger.error(
                    new Error('[CrdtAutoSave] Immediate full project persist recovery failed', { cause: error })
                );
            });
            if (recoveryCompleted) {
                return;
            }
            retryRequired = true;

            try {
                await persistCrdtProject();
                recordSuccess();
            } catch (error) {
                if (isStopped()) {
                    return;
                }
                recordFailure(error);
                logger.error(
                    new Error('[CrdtAutoSave] Incremental recovery failed; full persistence remains scheduled', {
                        cause: error,
                    })
                );
            }
        } finally {
            durabilityAttemptRunning = false;
            if (retryRequired) {
                const delay = durabilityRetryMs;
                durabilityRetryMs = Math.min(durabilityRetryMs * 2, MAX_DURABILITY_RETRY_MS);
                scheduleDurabilityAttempt(delay);
            }
            syncPendingState();
        }
    }

    function cancelIncrementalRetry(): void {
        if (incrementalRetryTimer !== null) {
            clearTimeout(incrementalRetryTimer);
            incrementalRetryTimer = null;
            syncPendingState();
        }
    }

    function scheduleIncrementalRetry(): void {
        if (isStopped() || incrementalRetryTimer !== null || incrementalTimer !== null) {
            return;
        }
        incrementalRetryTimer = setTimeout(() => {
            incrementalRetryTimer = null;
            runIncrementalPersist('retry');
            syncPendingState();
        }, incrementalRetryMs);
        syncPendingState();
    }

    function runIncrementalPersist(attempt: 'edit' | 'retry' = 'edit'): void {
        if (isStopped()) {
            return;
        }
        if (incrementalPersistRunning) {
            incrementalPersistQueued = true;
            syncPendingState();
            return;
        }
        incrementalPersistRunning = true;
        syncPendingState();
        let persistPromise: Promise<void>;
        try {
            persistPromise = persistCrdtProject();
        } catch (error) {
            persistPromise = Promise.reject(error instanceof Error ? error : new Error(String(error)));
        }
        persistPromise
            .then(() => {
                if (isStopped()) {
                    return null;
                }
                recordSuccess();
                incrementalRetryMs = INITIAL_INCREMENTAL_RETRY_MS;
                cancelIncrementalRetry();
                return null;
            })
            .catch((error: unknown) => {
                if (isStopped()) {
                    return null;
                }
                recordFailure(error);
                const errorMessage = extractFailureMessage(error);
                if (consecutiveFailures < FAILURE_NOTICE_THRESHOLD) {
                    logger.warn('[CrdtAutoSave] Incremental persist failed:', error);
                } else {
                    logger.error(
                        new Error(
                            `[CrdtAutoSave] Auto-save has failed ${consecutiveFailures} times consecutively. ` +
                                `Recent edits may not survive a browser restart. Check storage quota. Last error: ${errorMessage}`
                        )
                    );
                }
                if (attempt === 'retry') {
                    incrementalRetryMs = Math.min(incrementalRetryMs * 2, MAX_INCREMENTAL_RETRY_MS);
                }
                if (!incrementalPersistQueued) {
                    scheduleIncrementalRetry();
                }
                return null;
            })
            .finally(() => {
                incrementalPersistRunning = false;
                if (isStopped()) {
                    incrementalPersistQueued = false;
                    syncPendingState();
                    return;
                }
                if (!incrementalPersistQueued) {
                    syncPendingState();
                    return;
                }
                incrementalPersistQueued = false;
                if (incrementalTimer !== null || incrementalRetryTimer !== null) {
                    syncPendingState();
                    return;
                }
                runIncrementalPersist();
                syncPendingState();
            })
            .catch((error: unknown) => {
                logger.error(new Error('[CrdtAutoSave] Incremental persist settlement failed', { cause: error }));
            });
    }

    function scheduleIncrementalPersist(): void {
        if (isStopped()) {
            return;
        }
        cancelIncrementalRetry();
        const now = Date.now();
        if (burstStartMs === null) {
            burstStartMs = now;
        }
        if (incrementalTimer !== null) {
            clearTimeout(incrementalTimer);
        }
        // Standard debounce (2 s after the last edit), capped so a
        // continuously re-armed burst can never starve persistence beyond
        // MAX_WAIT_MS from its first edit.
        const delay = Math.min(DEBOUNCE_MS, burstStartMs + MAX_WAIT_MS - now);
        incrementalTimer = setTimeout(
            () => {
                incrementalTimer = null;
                burstStartMs = null;
                runIncrementalPersist();
                syncPendingState();
            },
            Math.max(0, delay)
        );
        syncPendingState();
    }

    /**
     * Best-effort flush of a pending debounced persist or idle retry on tab hide/close.
     * `pagehide` is the reliable unload signal (beforeunload is not);
     * `visibilitychange → hidden` additionally covers backgrounding, where
     * timers are throttled. Caveat (audit F1): the incremental save is
     * async IndexedDB work — the browser may kill the page before it
     * commits, so this bounds the loss window but cannot guarantee zero
     * loss on hard crash. Nothing stronger is available synchronously.
     */
    function flushPendingPersist(): void {
        if (isStopped() || (incrementalTimer === null && incrementalRetryTimer === null)) {
            return;
        }
        if (incrementalTimer !== null) {
            clearTimeout(incrementalTimer);
            incrementalTimer = null;
            burstStartMs = null;
        }
        cancelIncrementalRetry();
        runIncrementalPersist();
        syncPendingState();
    }

    function onPageHide(): void {
        flushPendingPersist();
    }

    function onVisibilityChange(): void {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            flushPendingPersist();
        }
    }

    function doNothing(): void {}
    let unsubscribe = doNothing;
    try {
        unsubscribe = automergeRepository.onChange(scheduleIncrementalPersist);
    } catch (error) {
        logger.error(new Error('[CrdtAutoSave] Failed to subscribe to repository changes', { cause: error }));
    }
    if (typeof window !== 'undefined') {
        window.addEventListener('pagehide', onPageHide);
    }
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibilityChange);
    }
    scheduleDurabilityAttempt(0);

    return () => {
        stopped = true;
        incrementalPersistQueued = false;
        consecutiveFailures = 0;
        failingSinceMs = null;
        resetHealthStoreIfNeeded();
        try {
            unsubscribe();
        } finally {
            if (typeof window !== 'undefined') {
                window.removeEventListener('pagehide', onPageHide);
            }
            if (typeof document !== 'undefined') {
                document.removeEventListener('visibilitychange', onVisibilityChange);
            }
            if (incrementalTimer !== null) {
                clearTimeout(incrementalTimer);
                incrementalTimer = null;
            }
            cancelIncrementalRetry();
            if (durabilityTimer !== null) {
                clearTimeout(durabilityTimer);
                durabilityTimer = null;
            }
            syncPendingState();
        }
    };
}
