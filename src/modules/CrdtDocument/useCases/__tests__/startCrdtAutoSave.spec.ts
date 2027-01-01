import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { autoSaveHealthStore } from '../../stores/autoSaveHealthStore';
import { crdtAutoSavePendingStore } from '../../stores/crdtAutoSavePendingStore';
import { startCrdtAutoSave } from '../startCrdtAutoSave';

const { compactProject, logger, onChange, persistCrdtProject, unsubscribe } = vi.hoisted(() => ({
    compactProject: vi.fn<() => Promise<void>>(),
    logger: { error: vi.fn(), warn: vi.fn() },
    onChange: vi.fn<(listener: () => void) => () => void>(),
    persistCrdtProject: vi.fn<() => Promise<void>>(),
    unsubscribe: vi.fn(),
}));

vi.mock('../../repositories/automergeRepository', () => ({
    automergeRepository: { onChange },
}));
vi.mock('../compactProject', () => ({ compactProject }));
vi.mock('../persistCrdtProject', () => ({ persistCrdtProject }));
vi.mock('#/infra/logger/appLogger', () => ({ logger }));

describe('startCrdtAutoSave', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        crdtAutoSavePendingStore.set(false);
        autoSaveHealthStore.set({ status: 'healthy' });
        compactProject.mockReset().mockResolvedValue(undefined);
        persistCrdtProject.mockReset().mockResolvedValue(undefined);
        onChange.mockReset().mockReturnValue(unsubscribe);
        unsubscribe.mockClear();
        logger.error.mockClear();
        logger.warn.mockClear();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('retries terminal project persistence without waiting for another repository change', async () => {
        compactProject
            .mockRejectedValueOnce(new Error('initial compact failed'))
            .mockRejectedValueOnce(new Error('compact recovery failed'))
            .mockResolvedValueOnce(undefined);
        persistCrdtProject.mockRejectedValueOnce(new Error('incremental recovery failed'));

        const stop = startCrdtAutoSave();

        await vi.advanceTimersByTimeAsync(0);
        expect(compactProject).toHaveBeenCalledTimes(2);
        expect(persistCrdtProject).toHaveBeenCalledOnce();
        expect(logger.warn).toHaveBeenCalledOnce();
        expect(logger.error).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(249);
        expect(compactProject).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(compactProject).toHaveBeenCalledTimes(3);
        expect(onChange).toHaveBeenCalledOnce();

        stop();
        expect(unsubscribe).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('caps repeated project durability retries and cancels them with the lifecycle', async () => {
        compactProject.mockRejectedValue(new Error('compact failed'));
        persistCrdtProject.mockRejectedValue(new Error('incremental recovery failed'));

        const stop = startCrdtAutoSave();
        await vi.advanceTimersByTimeAsync(0);

        for (const delay of [250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000]) {
            const callsBeforeRetry = compactProject.mock.calls.length;
            await vi.advanceTimersByTimeAsync(delay - 1);
            expect(compactProject).toHaveBeenCalledTimes(callsBeforeRetry);
            await vi.advanceTimersByTimeAsync(1);
            expect(compactProject).toHaveBeenCalledTimes(callsBeforeRetry + 2);
        }

        const callsAtCap = compactProject.mock.calls.length;
        await vi.advanceTimersByTimeAsync(29_999);
        expect(compactProject).toHaveBeenCalledTimes(callsAtCap);
        await vi.advanceTimersByTimeAsync(1);
        expect(compactProject).toHaveBeenCalledTimes(callsAtCap + 2);

        stop();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(compactProject).toHaveBeenCalledTimes(callsAtCap + 2);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('does not continue an in-flight recovery chain after the lifecycle stops', async () => {
        let rejectFirstCompact: ((error: Error) => void) | undefined;
        compactProject.mockImplementationOnce(
            () =>
                new Promise<void>((_resolve, reject) => {
                    rejectFirstCompact = reject;
                })
        );

        const stop = startCrdtAutoSave();
        await vi.advanceTimersByTimeAsync(0);
        expect(compactProject).toHaveBeenCalledOnce();

        stop();
        const rejectCompact = rejectFirstCompact;
        if (!rejectCompact) {
            throw new Error('Expected the initial compact to be pending');
        }
        rejectCompact(new Error('compact failed after stop'));
        await vi.advanceTimersByTimeAsync(0);

        expect(compactProject).toHaveBeenCalledOnce();
        expect(persistCrdtProject).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('keeps repository edits debounced after initial durability succeeds', async () => {
        const stop = startCrdtAutoSave();
        await vi.advanceTimersByTimeAsync(0);
        expect(compactProject).toHaveBeenCalledOnce();

        const listener = onChange.mock.calls[0]?.[0];
        if (!listener) {
            throw new Error('Expected a repository change listener');
        }
        listener();
        await vi.advanceTimersByTimeAsync(1_000);
        listener();
        await vi.advanceTimersByTimeAsync(1_999);
        expect(persistCrdtProject).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(persistCrdtProject).toHaveBeenCalledOnce();

        stop();
    });

    it('caps persistence lag during continuous edits at the max-wait bound', async () => {
        // Regression (audit F1): a burst that keeps re-arming the debounce
        // must still persist within MAX_WAIT_MS of its first edit instead of
        // starving indefinitely.
        const stop = startCrdtAutoSave();
        await vi.advanceTimersByTimeAsync(0);
        expect(compactProject).toHaveBeenCalledOnce();

        const listener = onChange.mock.calls[0]?.[0];
        if (!listener) {
            throw new Error('Expected a repository change listener');
        }

        // Edit once per second: the plain debounce never gets 2 s of idle.
        // Through t = 9 s persistence is still starved...
        for (let second = 0; second < 9; second++) {
            listener();
            await vi.advanceTimersByTimeAsync(1_000);
            expect(persistCrdtProject).not.toHaveBeenCalled();
        }

        // ...and one more edit at t = 9 s. The plain debounce would wait
        // until t = 11 s, but the cap (10 s from the burst's first edit)
        // forces the persist 1 s later.
        listener();
        await vi.advanceTimersByTimeAsync(999);
        expect(persistCrdtProject).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(persistCrdtProject).toHaveBeenCalledOnce();

        // A later edit starts a fresh burst with normal debounce semantics.
        listener();
        await vi.advanceTimersByTimeAsync(1_999);
        expect(persistCrdtProject).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        expect(persistCrdtProject).toHaveBeenCalledTimes(2);

        stop();
    });

    it('flushes a pending debounced persist on pagehide and on visibility hidden', async () => {
        const stop = startCrdtAutoSave();
        await vi.advanceTimersByTimeAsync(0);
        expect(compactProject).toHaveBeenCalledOnce();

        const listener = onChange.mock.calls[0]?.[0];
        if (!listener) {
            throw new Error('Expected a repository change listener');
        }

        // pagehide fires the pending persist immediately, without waiting
        // out the debounce.
        listener();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(persistCrdtProject).not.toHaveBeenCalled();
        window.dispatchEvent(new Event('pagehide'));
        expect(persistCrdtProject).toHaveBeenCalledOnce();

        // visibilitychange → hidden does the same for backgrounding (where
        // timers are throttled).
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        listener();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(persistCrdtProject).toHaveBeenCalledOnce();
        document.dispatchEvent(new Event('visibilitychange'));
        expect(persistCrdtProject).toHaveBeenCalledTimes(2);
        visibility.mockRestore();

        // Nothing pending: pagehide is a no-op (no pointless write).
        window.dispatchEvent(new Event('pagehide'));
        expect(persistCrdtProject).toHaveBeenCalledTimes(2);

        // After stop, lifecycle listeners are gone.
        stop();
        listener();
        window.dispatchEvent(new Event('pagehide'));
        await vi.advanceTimersByTimeAsync(5_000);
        expect(persistCrdtProject).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('retries a failed incremental persist while the document is idle', async () => {
        persistCrdtProject.mockRejectedValueOnce(new Error('transient persist failure'));

        const stop = startCrdtAutoSave();
        await vi.advanceTimersByTimeAsync(0);
        expect(compactProject).toHaveBeenCalledOnce();

        const listener = onChange.mock.calls[0]?.[0];
        if (!listener) {
            throw new Error('Expected a repository change listener');
        }
        listener();
        await vi.advanceTimersByTimeAsync(2_000);
        const failedPersist = persistCrdtProject.mock.results[0]?.value;
        if (!failedPersist) {
            throw new Error('Expected the incremental persist');
        }
        await failedPersist.catch(() => undefined);
        expect(persistCrdtProject).toHaveBeenCalledOnce();
        expect(logger.warn).toHaveBeenCalledOnce();
        expect(logger.error).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(249);
        expect(persistCrdtProject).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        expect(persistCrdtProject).toHaveBeenCalledTimes(2);
        const retriedPersist = persistCrdtProject.mock.results[1]?.value;
        if (!retriedPersist) {
            throw new Error('Expected the idle retry persist');
        }
        await retriedPersist;
        expect(vi.getTimerCount()).toBe(0);

        // A cleared streak warns for three further failures and errors on the fourth.
        persistCrdtProject.mockRejectedValue(new Error('later persist failure'));
        for (let attempt = 0; attempt < 3; attempt++) {
            listener();
            await vi.advanceTimersByTimeAsync(2_000);
            const laterFailure = persistCrdtProject.mock.results.at(-1)?.value;
            if (!laterFailure) {
                throw new Error('Expected the later incremental persist');
            }
            await laterFailure.catch(() => undefined);
        }
        expect(logger.error).not.toHaveBeenCalled();

        listener();
        await vi.advanceTimersByTimeAsync(2_000);
        const escalatedFailure = persistCrdtProject.mock.results.at(-1)?.value;
        if (!escalatedFailure) {
            throw new Error('Expected the escalated incremental persist');
        }
        await escalatedFailure.catch(() => undefined);
        expect(logger.error).toHaveBeenCalledOnce();

        stop();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('does not run a pending incremental retry after the auto-save lifecycle stops', async () => {
        persistCrdtProject.mockRejectedValue(new Error('persist failed'));

        const stop = startCrdtAutoSave();
        await vi.advanceTimersByTimeAsync(0);
        expect(compactProject).toHaveBeenCalledOnce();

        const listener = onChange.mock.calls[0]?.[0];
        if (!listener) {
            throw new Error('Expected a repository change listener');
        }
        listener();
        await vi.advanceTimersByTimeAsync(2_000);
        const failedPersist = persistCrdtProject.mock.results[0]?.value;
        if (!failedPersist) {
            throw new Error('Expected the incremental persist');
        }
        await failedPersist.catch(() => undefined);
        expect(persistCrdtProject).toHaveBeenCalledOnce();

        stop();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(persistCrdtProject).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('coalesces a pending incremental retry with a newer edit into one persist', async () => {
        persistCrdtProject.mockRejectedValueOnce(new Error('transient persist failure'));

        const stop = startCrdtAutoSave();
        await vi.advanceTimersByTimeAsync(0);
        expect(compactProject).toHaveBeenCalledOnce();

        const listener = onChange.mock.calls[0]?.[0];
        if (!listener) {
            throw new Error('Expected a repository change listener');
        }
        listener();
        await vi.advanceTimersByTimeAsync(2_000);
        const failedPersist = persistCrdtProject.mock.results[0]?.value;
        if (!failedPersist) {
            throw new Error('Expected the incremental persist');
        }
        await failedPersist.catch(() => undefined);
        expect(persistCrdtProject).toHaveBeenCalledOnce();

        listener();
        await vi.advanceTimersByTimeAsync(250);
        expect(persistCrdtProject).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1_750);
        expect(persistCrdtProject).toHaveBeenCalledTimes(2);
        const coalescedPersist = persistCrdtProject.mock.results[1]?.value;
        if (!coalescedPersist) {
            throw new Error('Expected the coalesced persist');
        }
        await coalescedPersist;

        stop();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('retries at the initial delay after edits cancel armed retries', async () => {
        persistCrdtProject.mockRejectedValue(new Error('persist failed'));

        const stop = startCrdtAutoSave();
        try {
            await vi.advanceTimersByTimeAsync(0);
            expect(compactProject).toHaveBeenCalledOnce();

            const listener = onChange.mock.calls[0]?.[0];
            if (!listener) {
                throw new Error('Expected a repository change listener');
            }

            for (let cycle = 0; cycle < 8; cycle++) {
                listener();
                await vi.advanceTimersByTimeAsync(2_000);
                const failedPersist = persistCrdtProject.mock.results.at(-1)?.value;
                if (!failedPersist) {
                    throw new Error('Expected the incremental persist');
                }
                await failedPersist.catch(() => undefined);
                expect(persistCrdtProject).toHaveBeenCalledTimes(cycle + 1);
                if (cycle < 7) {
                    listener();
                }
            }

            await vi.advanceTimersByTimeAsync(249);
            expect(persistCrdtProject).toHaveBeenCalledTimes(8);
            await vi.advanceTimersByTimeAsync(1);
            expect(persistCrdtProject).toHaveBeenCalledTimes(9);
        } finally {
            stop();
        }
        expect(vi.getTimerCount()).toBe(0);
    });

    it('flushes a pending incremental retry on pagehide and when the page is hidden', async () => {
        persistCrdtProject.mockRejectedValue(new Error('persist failed'));

        const stop = startCrdtAutoSave();
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
        try {
            await vi.advanceTimersByTimeAsync(0);
            expect(compactProject).toHaveBeenCalledOnce();

            const listener = onChange.mock.calls[0]?.[0];
            if (!listener) {
                throw new Error('Expected a repository change listener');
            }
            listener();
            await vi.advanceTimersByTimeAsync(2_000);
            const failedPersist = persistCrdtProject.mock.results[0]?.value;
            if (!failedPersist) {
                throw new Error('Expected the incremental persist');
            }
            await failedPersist.catch(() => undefined);
            expect(persistCrdtProject).toHaveBeenCalledOnce();

            window.dispatchEvent(new Event('pagehide'));
            expect(persistCrdtProject).toHaveBeenCalledTimes(2);
            const pageHidePersist = persistCrdtProject.mock.results[1]?.value;
            if (!pageHidePersist) {
                throw new Error('Expected the pagehide flush persist');
            }
            await pageHidePersist.catch(() => undefined);
            await vi.advanceTimersByTimeAsync(0);
            expect(persistCrdtProject).toHaveBeenCalledTimes(2);

            visibility.mockReturnValue('hidden');
            document.dispatchEvent(new Event('visibilitychange'));
            expect(persistCrdtProject).toHaveBeenCalledTimes(3);
        } finally {
            visibility.mockRestore();
            stop();
        }
        expect(vi.getTimerCount()).toBe(0);
    });

    it('reruns one overlapping incremental persist after the in-flight save settles', async () => {
        let resolveInFlight: (() => void) | undefined;
        persistCrdtProject.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    resolveInFlight = resolve;
                })
        );

        const stop = startCrdtAutoSave();
        try {
            await vi.advanceTimersByTimeAsync(0);
            expect(compactProject).toHaveBeenCalledOnce();

            const listener = onChange.mock.calls[0]?.[0];
            if (!listener) {
                throw new Error('Expected a repository change listener');
            }
            listener();
            await vi.advanceTimersByTimeAsync(2_000);
            expect(persistCrdtProject).toHaveBeenCalledOnce();
            const finishInFlight = resolveInFlight;
            if (!finishInFlight) {
                throw new Error('Expected the incremental persist to be pending');
            }

            listener();
            await vi.advanceTimersByTimeAsync(2_000);
            expect(persistCrdtProject).toHaveBeenCalledOnce();

            finishInFlight();
            await vi.advanceTimersByTimeAsync(0);
            expect(persistCrdtProject).toHaveBeenCalledTimes(2);
        } finally {
            stop();
        }
        expect(vi.getTimerCount()).toBe(0);
    });

    it('resets incremental retry backoff after a successful retry', async () => {
        persistCrdtProject.mockRejectedValue(new Error('persist failed'));

        const stop = startCrdtAutoSave();
        try {
            await vi.advanceTimersByTimeAsync(0);
            expect(compactProject).toHaveBeenCalledOnce();

            const listener = onChange.mock.calls[0]?.[0];
            if (!listener) {
                throw new Error('Expected a repository change listener');
            }
            listener();
            await vi.advanceTimersByTimeAsync(2_000);
            const firstFailure = persistCrdtProject.mock.results[0]?.value;
            if (!firstFailure) {
                throw new Error('Expected the incremental persist');
            }
            await firstFailure.catch(() => undefined);
            expect(persistCrdtProject).toHaveBeenCalledOnce();

            await vi.advanceTimersByTimeAsync(249);
            expect(persistCrdtProject).toHaveBeenCalledOnce();
            await vi.advanceTimersByTimeAsync(1);
            expect(persistCrdtProject).toHaveBeenCalledTimes(2);
            const firstRetry = persistCrdtProject.mock.results[1]?.value;
            if (!firstRetry) {
                throw new Error('Expected the first idle retry');
            }
            await firstRetry.catch(() => undefined);

            persistCrdtProject.mockResolvedValueOnce(undefined);
            await vi.advanceTimersByTimeAsync(499);
            expect(persistCrdtProject).toHaveBeenCalledTimes(2);
            await vi.advanceTimersByTimeAsync(1);
            expect(persistCrdtProject).toHaveBeenCalledTimes(3);
            const successfulRetry = persistCrdtProject.mock.results[2]?.value;
            if (!successfulRetry) {
                throw new Error('Expected the successful idle retry');
            }
            await successfulRetry;

            persistCrdtProject.mockRejectedValueOnce(new Error('persist failed again'));
            listener();
            await vi.advanceTimersByTimeAsync(2_000);
            const laterFailure = persistCrdtProject.mock.results[3]?.value;
            if (!laterFailure) {
                throw new Error('Expected the later incremental persist');
            }
            await laterFailure.catch(() => undefined);
            expect(persistCrdtProject).toHaveBeenCalledTimes(4);

            await vi.advanceTimersByTimeAsync(249);
            expect(persistCrdtProject).toHaveBeenCalledTimes(4);
            await vi.advanceTimersByTimeAsync(1);
            expect(persistCrdtProject).toHaveBeenCalledTimes(5);
        } finally {
            stop();
        }
        expect(vi.getTimerCount()).toBe(0);
    });

        stopSecond();
        expect(crdtAutoSavePendingStore.value).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('publishes failing health after 4 consecutive incremental failures and clears on the next success', async () => {
        vi.setSystemTime(1_000_000);
        const stop = startCrdtAutoSave();
        try {
            await vi.advanceTimersByTimeAsync(0);
            expect(compactProject).toHaveBeenCalledOnce();
            expect(autoSaveHealthStore.value).toEqual({ status: 'healthy' });

            const listener = onChange.mock.calls[0]?.[0];
            if (!listener) {
                throw new Error('Expected a repository change listener');
            }

            persistCrdtProject.mockRejectedValue(new Error('disk write failed'));
            for (let attempt = 0; attempt < 3; attempt++) {
                listener();
                await vi.advanceTimersByTimeAsync(2_000);
                const failedPersist = persistCrdtProject.mock.results.at(-1)?.value;
                if (!failedPersist) {
                    throw new Error('Expected the incremental persist');
                }
                await expect(failedPersist).rejects.toThrow('disk write failed');
                expect(autoSaveHealthStore.value).toEqual({ status: 'healthy' });
            }

            persistCrdtProject.mockRejectedValueOnce(
                new Error('quota wrapper', { cause: new DOMException('Quota exceeded', 'QuotaExceededError') })
            );
            listener();
            await vi.advanceTimersByTimeAsync(2_000);
            const quotaFailure = persistCrdtProject.mock.results.at(-1)?.value;
            if (!quotaFailure) {
                throw new Error('Expected the quota-failing incremental persist');
            }
            await expect(quotaFailure).rejects.toThrow('quota wrapper');
            expect(autoSaveHealthStore.value).toEqual({
                status: 'failing',
                consecutiveFailures: 4,
                failingSinceMs: 1_002_000,
                reason: 'quota',
                errorMessage: 'quota wrapper',
            });

            persistCrdtProject.mockRejectedValueOnce(new Error('generic storage failure'));
            listener();
            await vi.advanceTimersByTimeAsync(2_000);
            const storageFailure = persistCrdtProject.mock.results.at(-1)?.value;
            if (!storageFailure) {
                throw new Error('Expected the storage-failing incremental persist');
            }
            await expect(storageFailure).rejects.toThrow('generic storage failure');
            expect(autoSaveHealthStore.value).toEqual({
                status: 'failing',
                consecutiveFailures: 5,
                failingSinceMs: 1_002_000,
                reason: 'storage',
                errorMessage: 'generic storage failure',
            });

            persistCrdtProject.mockResolvedValueOnce(undefined);
            listener();
            await vi.advanceTimersByTimeAsync(2_000);
            const recoveredPersist = persistCrdtProject.mock.results.at(-1)?.value;
            if (!recoveredPersist) {
                throw new Error('Expected the recovering incremental persist');
            }
            await recoveredPersist;
            expect(autoSaveHealthStore.value).toEqual({ status: 'healthy' });
        } finally {
            stop();
        }
        expect(vi.getTimerCount()).toBe(0);
    });

    it('publishes failing health after 4 failed durability cycles and clears on durability recovery', async () => {
        vi.setSystemTime(2_000_000);
        compactProject.mockRejectedValue(new Error('compact failed'));
        persistCrdtProject.mockRejectedValue(new DOMException('Storage full', 'QuotaExceededError'));

        const stop = startCrdtAutoSave();
        try {
            await vi.advanceTimersByTimeAsync(0);
            expect(autoSaveHealthStore.value).toEqual({ status: 'healthy' });

            await vi.advanceTimersByTimeAsync(250);
            expect(autoSaveHealthStore.value).toEqual({ status: 'healthy' });

            await vi.advanceTimersByTimeAsync(500);
            expect(autoSaveHealthStore.value).toEqual({ status: 'healthy' });

            await vi.advanceTimersByTimeAsync(1_000);
            expect(autoSaveHealthStore.value).toEqual({
                status: 'failing',
                consecutiveFailures: 4,
                failingSinceMs: 2_000_000,
                reason: 'quota',
                errorMessage: 'Storage full',
            });

            persistCrdtProject.mockResolvedValueOnce(undefined);
            await vi.advanceTimersByTimeAsync(2_000);
            expect(autoSaveHealthStore.value).toEqual({ status: 'healthy' });

            compactProject.mockResolvedValueOnce(undefined);
            await vi.advanceTimersByTimeAsync(4_000);
            expect(autoSaveHealthStore.value).toEqual({ status: 'healthy' });
        } finally {
            stop();
        }
        expect(vi.getTimerCount()).toBe(0);
    });

    it('shares one consecutive failure counter across durability and incremental save paths', async () => {
        vi.setSystemTime(3_000_000);
        compactProject.mockRejectedValue(new Error('compact failed'));
        persistCrdtProject.mockRejectedValue(new Error('combined failure'));

        const stop = startCrdtAutoSave();
        try {
            await vi.advanceTimersByTimeAsync(0);
            expect(autoSaveHealthStore.value).toEqual({ status: 'healthy' });

            await vi.advanceTimersByTimeAsync(250);
            expect(autoSaveHealthStore.value).toEqual({ status: 'healthy' });

            const listener = onChange.mock.calls[0]?.[0];
            if (!listener) {
                throw new Error('Expected a repository change listener');
            }

            listener();
            window.dispatchEvent(new Event('pagehide'));
            const flushedPersist = persistCrdtProject.mock.results.at(-1)?.value;
            if (!flushedPersist) {
                throw new Error('Expected the flushed incremental persist');
            }
            await expect(flushedPersist).rejects.toThrow('combined failure');
            expect(autoSaveHealthStore.value).toEqual({ status: 'healthy' });

            await vi.advanceTimersByTimeAsync(250);
            const retriedPersist = persistCrdtProject.mock.results.at(-1)?.value;
            if (!retriedPersist) {
                throw new Error('Expected the retried incremental persist');
            }
            await expect(retriedPersist).rejects.toThrow('combined failure');
            expect(autoSaveHealthStore.value).toEqual({
                status: 'failing',
                consecutiveFailures: 4,
                failingSinceMs: 3_000_000,
                reason: 'storage',
                errorMessage: 'combined failure',
            });
        } finally {
            stop();
        }
        expect(vi.getTimerCount()).toBe(0);
    });

    it('clears failing health on stop and ignores in-flight rejections that settle after stop', async () => {
        autoSaveHealthStore.set({
            status: 'failing',
            consecutiveFailures: 7,
            failingSinceMs: 500,
            reason: 'storage',
            errorMessage: 'stale failure',
        });

        const stopFirst = startCrdtAutoSave();
        expect(autoSaveHealthStore.value).toEqual({ status: 'healthy' });

        await vi.advanceTimersByTimeAsync(0);
        const listenerFirst = onChange.mock.calls[0]?.[0];
        if (!listenerFirst) {
            throw new Error('Expected a repository change listener');
        }
        persistCrdtProject.mockRejectedValue(new Error('persist failed'));
        for (let attempt = 0; attempt < 4; attempt++) {
            listenerFirst();
            await vi.advanceTimersByTimeAsync(2_000);
            const failedPersist = persistCrdtProject.mock.results.at(-1)?.value;
            if (!failedPersist) {
                throw new Error('Expected the incremental persist');
            }
            await expect(failedPersist).rejects.toThrow('persist failed');
        }
        expect(autoSaveHealthStore.value?.status).toBe('failing');

        stopFirst();
        expect(autoSaveHealthStore.value).toEqual({ status: 'healthy' });

        let rejectInFlightCompact: ((error: Error) => void) | undefined;
        compactProject.mockImplementationOnce(
            () =>
                new Promise<void>((_resolve, reject) => {
                    rejectInFlightCompact = reject;
                })
        );
        const stopSecond = startCrdtAutoSave();
        await vi.advanceTimersByTimeAsync(0);
        stopSecond();
        rejectInFlightCompact?.(new Error('late compact rejection'));
        await vi.advanceTimersByTimeAsync(0);
        expect(autoSaveHealthStore.value).toEqual({ status: 'healthy' });

        compactProject.mockResolvedValueOnce(undefined);
        const stopThird = startCrdtAutoSave();
        await vi.advanceTimersByTimeAsync(0);
        const listenerThird = onChange.mock.calls[2]?.[0];
        if (!listenerThird) {
            throw new Error('Expected a repository change listener for third lifecycle');
        }
        for (let attempt = 0; attempt < 3; attempt++) {
            listenerThird();
            await vi.advanceTimersByTimeAsync(2_000);
            const failedPersist = persistCrdtProject.mock.results.at(-1)?.value;
            if (!failedPersist) {
                throw new Error('Expected the incremental persist');
            }
            await expect(failedPersist).rejects.toThrow('persist failed');
        }

        let rejectInFlightPersist: ((error: Error) => void) | undefined;
        persistCrdtProject.mockImplementationOnce(
            () =>
                new Promise<void>((_resolve, reject) => {
                    rejectInFlightPersist = reject;
                })
        );
        listenerThird();
        await vi.advanceTimersByTimeAsync(2_000);
        stopThird();
        rejectInFlightPersist?.(new Error('late incremental rejection'));
        await vi.advanceTimersByTimeAsync(0);
        expect(autoSaveHealthStore.value).toEqual({ status: 'healthy' });

        let rejectCrossLifecyclePersist: ((error: Error) => void) | undefined;
        compactProject.mockResolvedValue(undefined);
        const stopFourth = startCrdtAutoSave();
        await vi.advanceTimersByTimeAsync(0);
        const listenerFourth = onChange.mock.calls.at(-1)?.[0];
        if (!listenerFourth) {
            throw new Error('Expected a repository change listener for fourth lifecycle');
        }
        persistCrdtProject.mockImplementationOnce(
            () =>
                new Promise<void>((_resolve, reject) => {
                    rejectCrossLifecyclePersist = reject;
                })
        );
        listenerFourth();
        await vi.advanceTimersByTimeAsync(2_000);
        stopFourth();

        const stopFifth = startCrdtAutoSave();
        await vi.advanceTimersByTimeAsync(0);
        const listenerFifth = onChange.mock.calls.at(-1)?.[0];
        if (!listenerFifth) {
            throw new Error('Expected a repository change listener for fifth lifecycle');
        }
        persistCrdtProject.mockRejectedValue(new Error('fifth lifecycle failure'));
        for (let attempt = 0; attempt < 3; attempt++) {
            listenerFifth();
            await vi.advanceTimersByTimeAsync(2_000);
            const failedPersist = persistCrdtProject.mock.results.at(-1)?.value;
            if (!failedPersist) {
                throw new Error('Expected the incremental persist');
            }
            await expect(failedPersist).rejects.toThrow('fifth lifecycle failure');
            expect(autoSaveHealthStore.value).toEqual({ status: 'healthy' });
        }

        rejectCrossLifecyclePersist?.(new Error('stale fourth lifecycle rejection'));
        await vi.advanceTimersByTimeAsync(0);
        expect(autoSaveHealthStore.value).toEqual({ status: 'healthy' });
        stopFifth();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('tracks pending state across debounced edits, in-flight persistence, and settlement', async () => {
        let resolvePersist: (() => void) | undefined;
        persistCrdtProject.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    resolvePersist = resolve;
                })
        );

        const stop = startCrdtAutoSave();
        expect(crdtAutoSavePendingStore.value).toBe(true);

        await vi.advanceTimersByTimeAsync(0);
        expect(crdtAutoSavePendingStore.value).toBe(false);

        const listener = onChange.mock.calls[0]?.[0];
        if (!listener) {
            throw new Error('Expected a repository change listener');
        }

        listener();
        expect(crdtAutoSavePendingStore.value).toBe(true);

        await vi.advanceTimersByTimeAsync(2_000);
        expect(persistCrdtProject).toHaveBeenCalledOnce();
        expect(crdtAutoSavePendingStore.value).toBe(true);

        resolvePersist?.();
        await vi.advanceTimersByTimeAsync(0);
        expect(crdtAutoSavePendingStore.value).toBe(false);

        stop();
    });

    it('keeps pending state true while a failed incremental persist awaits retry until the retry succeeds', async () => {
        persistCrdtProject.mockRejectedValueOnce(new Error('transient persist failure'));

        const stop = startCrdtAutoSave();
        await vi.advanceTimersByTimeAsync(0);
        expect(crdtAutoSavePendingStore.value).toBe(false);

        const listener = onChange.mock.calls[0]?.[0];
        if (!listener) {
            throw new Error('Expected a repository change listener');
        }

        listener();
        expect(crdtAutoSavePendingStore.value).toBe(true);

        await vi.advanceTimersByTimeAsync(2_000);
        const failedPersist = persistCrdtProject.mock.results[0]?.value;
        if (!failedPersist) {
            throw new Error('Expected the incremental persist');
        }
        await expect(failedPersist).rejects.toThrow('transient persist failure');
        expect(crdtAutoSavePendingStore.value).toBe(true);

        await vi.advanceTimersByTimeAsync(250);
        const retriedPersist = persistCrdtProject.mock.results[1]?.value;
        if (!retriedPersist) {
            throw new Error('Expected the retry persist');
        }
        await retriedPersist;
        expect(crdtAutoSavePendingStore.value).toBe(false);

        stop();
    });

    it('clears pending state when the auto-save lifecycle stops with pending timers or work', async () => {
        const stop = startCrdtAutoSave();
        await vi.advanceTimersByTimeAsync(0);
        expect(crdtAutoSavePendingStore.value).toBe(false);

        const listener = onChange.mock.calls[0]?.[0];
        if (!listener) {
            throw new Error('Expected a repository change listener');
        }

        listener();
        expect(crdtAutoSavePendingStore.value).toBe(true);

        stop();
        expect(crdtAutoSavePendingStore.value).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('does not let a stale stopped instance clear pending state owned by a newer instance', async () => {
        let resolveFirstPersist: (() => void) | undefined;
        persistCrdtProject.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    resolveFirstPersist = resolve;
                })
        );

        const stopFirst = startCrdtAutoSave();
        await vi.advanceTimersByTimeAsync(0);
        const firstListener = onChange.mock.calls[0]?.[0];
        if (!firstListener) {
            throw new Error('Expected a repository change listener for the first instance');
        }

        firstListener();
        await vi.advanceTimersByTimeAsync(2_000);
        expect(persistCrdtProject).toHaveBeenCalledOnce();
        stopFirst();
        expect(crdtAutoSavePendingStore.value).toBe(false);

        const stopSecond = startCrdtAutoSave();
        await vi.advanceTimersByTimeAsync(0);
        const secondListener = onChange.mock.calls[1]?.[0];
        if (!secondListener) {
            throw new Error('Expected a repository change listener for the second instance');
        }

        secondListener();
        expect(crdtAutoSavePendingStore.value).toBe(true);

        resolveFirstPersist?.();
        await vi.advanceTimersByTimeAsync(0);
        expect(crdtAutoSavePendingStore.value).toBe(true);

        stopSecond();
        expect(crdtAutoSavePendingStore.value).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
    });
});
