import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Drive the real instrumented schedulerWorker module (not a string-eval of its
// source) so V8 coverage attributes execution to schedulerWorker.ts. The worker
// assigns `self.onmessage` and uses the global setInterval/clearInterval, so we
// stub those on `self` (=== globalThis in jsdom) before importing.

type TickMsg = {
    type: 'tick';
    generation: number;
    sequence: number;
    scheduledAtMs: number;
    sentAtMs: number;
};

describe('schedulerWorker', () => {
    let postedMessages: TickMsg[];
    let originalPostMessage: typeof self.postMessage;

    beforeEach(() => {
        vi.useFakeTimers();
        postedMessages = [];
        originalPostMessage = self.postMessage.bind(self);
        // The worker posts ticks to `self`; capture them without touching the DOM.
        vi.stubGlobal('postMessage', (msg: TickMsg) => postedMessages.push(msg));
    });

    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        self.postMessage = originalPostMessage;
        // Reset the module so the next test re-registers a fresh onmessage and
        // does not inherit a previously-started interval id.
        vi.resetModules();
    });

    async function loadWorker(): Promise<void> {
        // The worker module has no exports (it only registers self.onmessage),
        // so this is a side-effect import. The instrumentation lives in the
        // imported source, which is what gives V8 coverage attribution.
        await import('../../workers/schedulerWorker');
    }

    it('starts an interval that posts a tick every `interval` ms', async () => {
        await loadWorker();
        const firstDeadlineMs = performance.timeOrigin + performance.now() + 10;
        self.onmessage?.({ data: { type: 'start', interval: 10, generation: 1 } } as MessageEvent);

        expect(postedMessages).toHaveLength(0);
        vi.advanceTimersByTime(10);
        expect(postedMessages[0]).toEqual({
            type: 'tick',
            generation: 1,
            sequence: 1,
            scheduledAtMs: firstDeadlineMs,
            sentAtMs: firstDeadlineMs,
        });
        vi.advanceTimersByTime(20);
        expect(postedMessages).toHaveLength(3); // 10, 20, 30 ms → 3 ticks
        expect(postedMessages.map((message) => message.sequence)).toEqual([1, 2, 3]);
    });

    it('reports missed timer slots without carrying a stall into later wake-lateness measurements', async () => {
        const now = vi.spyOn(performance, 'now');
        now.mockReturnValueOnce(0).mockReturnValueOnce(35).mockReturnValueOnce(40);
        await loadWorker();
        self.onmessage?.({ data: { type: 'start', interval: 10, generation: 1 } } as MessageEvent);

        vi.advanceTimersByTime(10);
        expect(postedMessages[0]).toMatchObject({
            sequence: 3,
            scheduledAtMs: performance.timeOrigin + 30,
            sentAtMs: performance.timeOrigin + 35,
        });

        vi.advanceTimersByTime(10);
        expect(postedMessages[1]).toMatchObject({
            sequence: 4,
            scheduledAtMs: performance.timeOrigin + 40,
            sentAtMs: performance.timeOrigin + 40,
        });
        now.mockRestore();
    });

    it.each([
        {
            phase: 'before the first deadline',
            callbackTimes: [9.75, 19.75, 29.75, 39.75],
            expectedTicks: [
                { sequence: 1, scheduled: 10, sent: 19.75 },
                { sequence: 2, scheduled: 20, sent: 29.75 },
                { sequence: 3, scheduled: 30, sent: 39.75 },
            ],
        },
        {
            phase: 'after missed slots',
            callbackTimes: [35, 39.75, 49.75, 59.75],
            expectedTicks: [
                { sequence: 3, scheduled: 30, sent: 35 },
                { sequence: 4, scheduled: 40, sent: 49.75 },
                { sequence: 5, scheduled: 50, sent: 59.75 },
            ],
        },
    ])('keeps early callbacks $phase from publishing future deadlines', async ({ callbackTimes, expectedTicks }) => {
        const now = vi.spyOn(performance, 'now').mockReturnValueOnce(0);
        for (const callbackTime of callbackTimes) {
            now.mockReturnValueOnce(callbackTime);
        }
        await loadWorker();
        self.onmessage?.({ data: { type: 'start', interval: 10, generation: 1 } } as MessageEvent);

        for (let callbackIndex = 0; callbackIndex < callbackTimes.length; callbackIndex++) {
            vi.advanceTimersByTime(10);
        }

        expect(postedMessages).toEqual(
            expectedTicks.map(({ sequence, scheduled, sent }) => ({
                type: 'tick',
                generation: 1,
                sequence,
                scheduledAtMs: performance.timeOrigin + scheduled,
                sentAtMs: performance.timeOrigin + sent,
            }))
        );
        for (const message of postedMessages) {
            expect(message.sentAtMs).toBeGreaterThanOrEqual(message.scheduledAtMs);
        }
    });

    it('defaults to a 10 ms interval when interval is not positive', async () => {
        await loadWorker();
        // interval <= 0 falls back to the 10 ms floor.
        self.onmessage?.({ data: { type: 'start', interval: 0, generation: 1 } } as MessageEvent);
        vi.advanceTimersByTime(10);
        expect(postedMessages).toHaveLength(1);

        self.onmessage?.({ data: { type: 'start', interval: -5, generation: 1 } } as MessageEvent);
        vi.advanceTimersByTime(10);
        // The previous interval was cleared and a new 10ms one started.
        expect(postedMessages.length).toBeGreaterThanOrEqual(2);
    });

    it('ignores malformed commands without stopping an active interval', async () => {
        await loadWorker();
        expect(() => {
            self.onmessage?.({ data: null } as MessageEvent);
        }).not.toThrow();

        self.onmessage?.({ data: { type: 'start', interval: 10, generation: 1 } } as MessageEvent);
        self.onmessage?.({ data: { type: 'unknown' } } as MessageEvent);
        self.onmessage?.({
            data: { type: 'start', interval: Number.POSITIVE_INFINITY, generation: 1 },
        } as MessageEvent);
        vi.advanceTimersByTime(10);

        expect(postedMessages).toHaveLength(1);
    });

    it('replaces the cadence and resets sequence and generation on restart', async () => {
        await loadWorker();
        self.onmessage?.({ data: { type: 'start', interval: 10, generation: 1 } } as MessageEvent);
        vi.advanceTimersByTime(20);
        expect(postedMessages.map(({ generation, sequence }) => [generation, sequence])).toEqual([
            [1, 1],
            [1, 2],
        ]);
        self.onmessage?.({ data: { type: 'start', interval: 20, generation: 2 } } as MessageEvent);
        expect(vi.getTimerCount()).toBe(1);
        vi.advanceTimersByTime(19);
        expect(postedMessages).toHaveLength(2);
        vi.advanceTimersByTime(41);
        expect(postedMessages.map(({ generation, sequence }) => [generation, sequence])).toEqual([
            [1, 1],
            [1, 2],
            [2, 1],
            [2, 2],
            [2, 3],
        ]);
    });

    it('stops, rejects an invalid generation, and starts one fresh cadence', async () => {
        await loadWorker();
        self.onmessage?.({ data: { type: 'start', interval: 10, generation: 1 } } as MessageEvent);
        vi.advanceTimersByTime(10);
        self.onmessage?.({ data: { type: 'stop' } } as MessageEvent);
        expect(vi.getTimerCount()).toBe(0);
        self.onmessage?.({ data: { type: 'start', interval: 10, generation: 0 } } as MessageEvent);
        expect(vi.getTimerCount()).toBe(0);
        vi.advanceTimersByTime(50);
        expect(postedMessages.map(({ generation, sequence }) => [generation, sequence])).toEqual([[1, 1]]);
        self.onmessage?.({ data: { type: 'start', interval: 10, generation: 2 } } as MessageEvent);
        expect(vi.getTimerCount()).toBe(1);
        vi.advanceTimersByTime(30);
        expect(postedMessages.map(({ generation, sequence }) => [generation, sequence])).toEqual([
            [1, 1],
            [2, 1],
            [2, 2],
            [2, 3],
        ]);
    });

    it('does not crash and posts nothing when stop arrives before any start', async () => {
        await loadWorker();
        self.onmessage?.({ data: { type: 'stop' } } as MessageEvent);
        vi.advanceTimersByTime(50);
        expect(postedMessages).toHaveLength(0);
    });
});
