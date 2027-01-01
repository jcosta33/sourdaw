import { captureOrdinaryGainHistoryPrefix } from './captureOrdinaryGainHistoryPrefix';
import { commitRecordingLaneHistory } from './commitRecordingLaneHistory';
import { laneBaselines } from './recordingSessionState';
import { finalizedGainHistoryEpochs, writePassCompBaselines } from './writePassCompBaselines';

export function flushPendingGainRecordingHistory(laneId: string): void {
    const segment = writePassCompBaselines.get(laneId);
    if (segment === undefined) {
        return;
    }
    const completeOrdinaryPrefix = captureOrdinaryGainHistoryPrefix(laneId, {
        points: segment.beforePoints,
        comp: segment.beforeComp,
    });
    writePassCompBaselines.delete(laneId);
    laneBaselines.delete(laneId);
    completeOrdinaryPrefix?.();
    commitRecordingLaneHistory([
        {
            laneId,
            beforePoints: segment.beforePoints,
            afterPoints: segment.afterPoints,
            comp: { before: segment.beforeComp, after: segment.afterComp },
        },
    ]);
    finalizedGainHistoryEpochs.set(laneId, (finalizedGainHistoryEpochs.get(laneId) ?? 0) + 1);
}
