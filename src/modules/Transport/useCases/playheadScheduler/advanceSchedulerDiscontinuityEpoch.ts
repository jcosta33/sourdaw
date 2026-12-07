import { schedulerSession } from './schedulerSession';

export function advancePreviewRelocationEpoch(): void {
    schedulerSession.previewRelocationEpoch = (schedulerSession.previewRelocationEpoch + 1) % Number.MAX_SAFE_INTEGER;
    schedulerSession.observeTempoPreviewClock?.();
}

export function advanceSchedulerDiscontinuityEpoch(naturalWrap = false): number {
    if (
        !Number.isSafeInteger(schedulerSession.discontinuityEpoch) ||
        schedulerSession.discontinuityEpoch >= Number.MAX_SAFE_INTEGER
    ) {
        schedulerSession.discontinuityEpoch = 1;
    } else {
        schedulerSession.discontinuityEpoch += 1;
    }
    if (!naturalWrap) {
        advancePreviewRelocationEpoch();
    }
    return schedulerSession.discontinuityEpoch;
}
