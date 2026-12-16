import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Page } from 'playwright';
import { confirmPluginLive } from '../desktopLatencyConnect.ts';

const live = 'Engine: ready device instances: 1, audio track strips: 1';

afterEach(() => vi.useRealTimers());

describe('packaged plugin live diagnostic', () => {
    it('reports the last completed sample when the outer step expires', async () => {
        vi.useFakeTimers();
        const evaluate = vi.fn().mockResolvedValue('');
        const promise = confirmPluginLive({ evaluate } as unknown as Page, []);
        const result = promise.catch((error: Error) => error);
        await vi.advanceTimersByTimeAsync(15_000);
        const error = await result;
        expect(error.message).toContain('did not complete within 15000 ms');
        expect(error.message).toContain('engine title "" at 14750 ms');
        expect(evaluate).toHaveBeenCalledTimes(60);
    });

    it('reports no sample and ignores a late live result', async () => {
        vi.useFakeTimers();
        let resolve!: (title: string) => void;
        const evaluate = vi.fn(
            () =>
                new Promise<string>((done) => {
                    resolve = done;
                })
        );
        const result = confirmPluginLive({ evaluate } as unknown as Page, []).catch((error: Error) => error);
        await vi.advanceTimersByTimeAsync(15_000);
        const error = await result;
        expect(error.message).toContain('no completed engine title sample');
        resolve(live);
        await vi.runAllTimersAsync();
        expect(evaluate).toHaveBeenCalledTimes(1);
    });

    it('retains the last sample when an in-flight read resolves after expiry', async () => {
        vi.useFakeTimers();
        let resolve!: (title: string) => void;
        const evaluate = vi.fn().mockImplementation(() =>
            evaluate.mock.calls.length === 60
                ? new Promise<string>((done) => {
                      resolve = done;
                  })
                : Promise.resolve('waiting')
        );
        const result = confirmPluginLive({ evaluate } as unknown as Page, []).catch((error: Error) => error);
        await vi.advanceTimersByTimeAsync(15_000);
        const error = await result;
        expect(error.message).toContain('engine title "waiting" at 14500 ms');
        resolve(live);
        await vi.runAllTimersAsync();
        expect(evaluate).toHaveBeenCalledTimes(60);
    });

    it('passes immediately for an in-window live title', async () => {
        vi.useFakeTimers();
        const evaluate = vi.fn().mockResolvedValue(live);
        await expect(confirmPluginLive({ evaluate } as unknown as Page, [])).resolves.toBeUndefined();
        expect(evaluate).toHaveBeenCalledTimes(1);
    });
});
