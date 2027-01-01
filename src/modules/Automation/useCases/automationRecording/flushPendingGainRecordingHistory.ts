import { automationStore } from '../../stores/automationStore';

import { captureOrdinaryGainHistoryPrefix } from './captureOrdinaryGainHistoryPrefix';
import { commitRecordingLaneHistory } from './commitRecordingLaneHistory';
import { laneBaselines } from './recordingSessionState';
import { finalizedGainHistoryEpochs, writePassCompBaselines } from './writePassCompBaselines';

function captureCurrentOrdinaryPrefix(laneId: string): (() => void) | undefined {
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
    if (!lane) {
        return undefined;
    }
    return captureOrdinaryGainHistoryPrefix(laneId, {
        points: lane.points,
        comp: lane.writePassComp ?? null,
    });
}

export function flushPendingGainRecordingHistory(
    laneId: string,
    completeOrdinaryPrefix?: (() => void) | null
): void {
    const segment = writePassCompBaselines.get(laneId);
    if (segment === undefined) {
        const finishOrdinary = completeOrdinaryPrefix ?? captureCurrentOrdinaryPrefix(laneId);
        if (finishOrdinary) {
            finishOrdinary();
            laneBaselines.delete(laneId);
            finalizedGainHistoryEpochs.set(laneId, (finalizedGainHistoryEpochs.get(laneId) ?? 0) + 1);
        }
        return;
    }
    const completeSegmentOrdinary = captureOrdinaryGainHistoryPrefix(laneId, {
        points: segment.beforePoints,
        comp: segment.beforeComp,
    });
    writePassCompBaselines.delete(laneId);
    laneBaselines.delete(laneId);
    completeSegmentOrdinary?.();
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
