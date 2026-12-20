import { afterEach, describe, expect, it, vi } from 'vitest';

import { getSchedulerStartupDiagnostics } from '../getSchedulerStartupDiagnostics';
import { schedulerSession } from '../playheadScheduler/schedulerSession';
import { schedulerTimingDiagnostics } from '../playheadScheduler/schedulerTimingDiagnostics';

describe('getSchedulerStartupDiagnostics', () => {
    const originalWorker = schedulerSession.worker;
    const originalGeneration = schedulerSession.generation;

    afterEach(() => {
        schedulerSession.worker = originalWorker;
        schedulerSession.generation = originalGeneration;
        schedulerTimingDiagnostics.reset(10);
        vi.unstubAllGlobals();
    });

    it('returns detached scalar snapshots for absent and present workers', () => {
        schedulerTimingDiagnostics.reset(10);
        schedulerSession.worker = null;
        schedulerSession.generation = 3;
        const before = getSchedulerStartupDiagnostics();
        expect(before.workerPresent).toBe(false);
        expect(before.generation).toBe(3);
        expect(before.timing.messagesReceived).toBe(0);

        vi.stubGlobal('Worker', class {});
        schedulerSession.worker = new Worker('test');
        schedulerSession.generation = 4;
        schedulerTimingDiagnostics.recordTickMessage(1, 0, 1, 2);
        const after = getSchedulerStartupDiagnostics();
        expect(after.workerPresent).toBe(true);
        expect(after.generation).toBe(4);
        expect(after.timing.messagesReceived).toBe(1);
        expect(after.timing.workerWakeLatenessMs.last).toBe(1);
        expect(before.timing.messagesReceived).toBe(0);
        expect(before.timing.workerWakeLatenessMs.last).toBe(0);
        expect(Object.keys(after)).toEqual(['workerPresent', 'generation', 'timing']);
    });
});
