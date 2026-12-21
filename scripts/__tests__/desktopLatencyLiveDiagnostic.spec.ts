import { ok } from 'node:assert/strict';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { confirmPluginLive } from '../desktopLatencyConnect.ts';

const live = 'Engine: ready device instances: 1, audio track strips: 2';
const stale = 'Engine: ready device instances: 1, audio track strips: 1';

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('packaged plugin live diagnostic', () => {
    it('reports the last completed sample when the outer step expires', async () => {
        vi.useFakeTimers();
        const evaluate = vi.fn().mockResolvedValue('');
        const promise = confirmPluginLive(evaluate, []);
        const result = promise.catch((error: Error) => error);
        await vi.advanceTimersByTimeAsync(15_000);
        const error = await result;
        ok(error instanceof Error);
        expect(error.message).toContain('did not complete within 15000 ms');
        expect(error.message).toContain('engine title "" at 14750 ms');
        expect(evaluate).toHaveBeenCalledTimes(60);
    });

    it('reports no sample and ignores a late live result', async () => {
        vi.useFakeTimers();
        let resolveTitle!: (title: string) => void;
        const evaluate = vi.fn(
            () =>
                new Promise<string>((resolve) => {
                    resolveTitle = resolve;
                })
        );
        const result = confirmPluginLive(evaluate, []).catch((error: Error) => error);
        await vi.advanceTimersByTimeAsync(15_000);
        const error = await result;
        ok(error instanceof Error);
        expect(error.message).toContain('no completed engine title sample');
        resolveTitle(live);
        await vi.runAllTimersAsync();
        expect(evaluate).toHaveBeenCalledTimes(1);
    });

    it('retains the last sample when an in-flight read resolves after expiry', async () => {
        vi.useFakeTimers();
        let resolveTitle!: (title: string) => void;
        const evaluate = vi.fn().mockImplementation(() => {
            if (evaluate.mock.calls.length === 60) {
                return new Promise<string>((resolve) => {
                    resolveTitle = resolve;
                });
            }
            return Promise.resolve('waiting');
        });
        const result = confirmPluginLive(evaluate, []).catch((error: Error) => error);
        await vi.advanceTimersByTimeAsync(15_000);
        const error = await result;
        ok(error instanceof Error);
        expect(error.message).toContain('engine title "waiting" at 14500 ms');
        resolveTitle(live);
        await vi.runAllTimersAsync();
        expect(evaluate).toHaveBeenCalledTimes(60);
    });

    it('does not poll after outer expiry when the inner clock starts one millisecond later', async () => {
        vi.useFakeTimers();
        const now = Date.now.bind(Date);
        let calls = 0;
        vi.spyOn(Date, 'now').mockImplementation(() => now() + (calls++ === 0 ? 0 : 1));
        const evaluate = vi.fn().mockResolvedValue('waiting');
        const result = confirmPluginLive(evaluate, []).catch((error: Error) => error);
        await vi.advanceTimersByTimeAsync(15_000);
        const error = await result;
        ok(error instanceof Error);
        expect(error.message).toContain('engine title "waiting" at 14751 ms');
        await vi.runAllTimersAsync();
        expect(evaluate).toHaveBeenCalledTimes(60);
    });

    it('rejects the stale one-strip title until expiry and retains the last sample', async () => {
        vi.useFakeTimers();
        const evaluate = vi.fn().mockResolvedValue(stale);
        const result = confirmPluginLive(evaluate, []).catch((error: Error) => error);
        await vi.advanceTimersByTimeAsync(15_000);
        const error = await result;
        ok(error instanceof Error);
        expect(error.message).toContain('did not complete within 15000 ms');
        expect(error.message).toContain(`engine title "${stale}" at 14750 ms`);
        expect(evaluate).toHaveBeenCalledTimes(60);
        await vi.runAllTimersAsync();
        expect(evaluate).toHaveBeenCalledTimes(60);
    });

    it('rejects an overdue poll before the outer expiry callback runs', async () => {
        vi.useFakeTimers();
        const base = Date.now();
        let wallTime = base + 1;
        let clockReads = 0;
        vi.spyOn(Date, 'now').mockImplementation(() => (clockReads++ === 0 ? base : wallTime));
        const evaluate = vi.fn().mockResolvedValueOnce('waiting').mockResolvedValue(live);
        const result = confirmPluginLive(evaluate, []).catch((error: Error) => error);
        await vi.advanceTimersByTimeAsync(0);
        expect(evaluate).toHaveBeenCalledTimes(1);

        wallTime = base + 15_000;
        await vi.advanceTimersByTimeAsync(250);
        const error = await result;
        ok(error instanceof Error);
        expect(error.message).toContain('engine title "waiting" at 1 ms');
        expect(evaluate).toHaveBeenCalledTimes(1);
    });

    it('rejects a first live read completed at the outer deadline', async () => {
        vi.useFakeTimers();
        const base = Date.now();
        let wallTime = base + 1;
        let clockReads = 0;
        vi.spyOn(Date, 'now').mockImplementation(() => (clockReads++ === 0 ? base : wallTime));
        let resolveTitle!: (title: string) => void;
        const evaluate = vi.fn(
            () =>
                new Promise<string>((resolve) => {
                    resolveTitle = resolve;
                })
        );
        const result = confirmPluginLive(evaluate, []).catch((error: Error) => error);
        await vi.advanceTimersByTimeAsync(0);
        expect(evaluate).toHaveBeenCalledTimes(1);

        wallTime = base + 15_000;
        resolveTitle(live);
        await vi.advanceTimersByTimeAsync(0);
        const error = await result;
        ok(error instanceof Error);
        expect(error.message).toContain('no completed engine title sample');
        expect(evaluate).toHaveBeenCalledTimes(1);
    });

    it('passes immediately for an in-window live title', async () => {
        vi.useFakeTimers();
        const evaluate = vi.fn().mockResolvedValue(live);
        await expect(confirmPluginLive(evaluate, [])).resolves.toBeUndefined();
        expect(evaluate).toHaveBeenCalledTimes(1);
    });
});
