import { describe, expect, it } from 'vitest';

import {
    captureMemorySnapshot,
    computeBlockLoadMetrics,
    computeExportSpeed,
    computeScrollSmoothness,
} from '../project-scale/metrics';

describe('project-scale metrics', () => {
    it('drives peakLoadRatio and dropoutCount from worst-case block rather than mean', () => {
        // 128 frames at 48 kHz -> budgetMs = 2.666667 ms.
        // Mean is 0.68 ms (< budget) and p95 is 1.1 ms (< budget), while one
        // unsorted spike of 3.2 ms exceeds the budget and causes 1 dropout.
        const durations = [
            0.4, 0.6, 0.5, 3.2, 0.6, 0.4, 0.7, 0.5, 0.3, 0.9, 0.5, 0.4, 1.1, 0.6, 0.5, 0.4, 0.6, 0.5, 0.4, 0.5,
        ];

        const metrics = computeBlockLoadMetrics(durations, 128, 48_000);

        expect(metrics.totalBlocks).toBe(20);
        expect(metrics.budgetMs).toBeCloseTo((128 / 48_000) * 1000, 6);
        expect(metrics.meanBlockMs).toBeCloseTo(0.68, 6);
        expect(metrics.p95BlockMs).toBe(1.1);
        expect(metrics.maxBlockMs).toBe(3.2);
        expect(metrics.peakLoadRatio).toBeCloseTo(3.2 / metrics.budgetMs, 6);
        expect(metrics.peakLoadRatio).toBeGreaterThan(1);
        expect(metrics.dropoutCount).toBe(1);
    });

    it('treats durations equal to budgetMs as zero dropouts and peakLoadRatio 1', () => {
        const budgetMs = (128 / 48_000) * 1000;
        const metrics = computeBlockLoadMetrics([budgetMs * 0.5, budgetMs], 128, 48_000);

        expect(metrics.peakLoadRatio).toBe(1);
        expect(metrics.dropoutCount).toBe(0);
    });

    it('rejects invalid block load inputs', () => {
        expect(() => computeBlockLoadMetrics([], 128, 48_000)).toThrow();
        expect(() => computeBlockLoadMetrics([1, -0.1], 128, 48_000)).toThrow();
        expect(() => computeBlockLoadMetrics([Number.NaN], 128, 48_000)).toThrow();
        expect(() => computeBlockLoadMetrics([1], 0, 48_000)).toThrow();
        expect(() => computeBlockLoadMetrics([1], 128, 0)).toThrow();
    });

    it('computes export speed and rejects non-positive inputs', () => {
        expect(computeExportSpeed(12, 0.5)).toBe(24);
        expect(() => computeExportSpeed(0, 1)).toThrow();
        expect(() => computeExportSpeed(1, 0)).toThrow();
        expect(() => computeExportSpeed(Number.POSITIVE_INFINITY, 1)).toThrow();
    });

    it('computes measured and unmeasured scroll smoothness', () => {
        const measured = computeScrollSmoothness([10, 22, 12, 14]);
        expect(measured).toEqual({
            measured: true,
            fps: 4000 / 58,
            worstFrameMs: 22,
            droppedFrames: 1,
            totalFrames: 4,
        });

        expect(computeScrollSmoothness([], 'No browser attached')).toEqual({
            measured: false,
            reason: 'No browser attached',
        });
        expect(computeScrollSmoothness([])).toEqual({
            measured: false,
            reason: 'No scroll frame timings were captured',
        });
        expect(() => computeScrollSmoothness([10, 0])).toThrow();
    });

    it('captures memory snapshot with positive byte counts', () => {
        const snapshot = captureMemorySnapshot();
        expect(snapshot.rssBytes).toBeGreaterThan(0);
        expect(snapshot.heapUsedBytes).toBeGreaterThan(0);
        expect(snapshot.heapTotalBytes).toBeGreaterThan(0);
    });
});
