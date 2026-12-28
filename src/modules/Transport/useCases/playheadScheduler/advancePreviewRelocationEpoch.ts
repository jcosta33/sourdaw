import { schedulerSession } from './schedulerSession';

export function advancePreviewRelocationEpoch(): void {
    schedulerSession.previewRelocationEpoch = (schedulerSession.previewRelocationEpoch + 1) % Number.MAX_SAFE_INTEGER;
    schedulerSession.observeTempoPreviewClock?.();
}
