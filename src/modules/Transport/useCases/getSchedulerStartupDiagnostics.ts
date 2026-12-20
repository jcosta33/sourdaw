import { getSchedulerTimingDiagnostics } from './getSchedulerTimingDiagnostics';
import { schedulerSession } from './playheadScheduler/schedulerSession';

export function getSchedulerStartupDiagnostics() {
    return {
        workerPresent: schedulerSession.worker !== null,
        generation: schedulerSession.generation,
        timing: getSchedulerTimingDiagnostics(),
    };
}
