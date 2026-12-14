import { advancePreviewRelocationEpoch } from './advancePreviewRelocationEpoch';
import { schedulerSession } from './schedulerSession';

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
