import { automationStore } from '../../stores/automationStore';

import { captureOrdinaryGainHistoryPrefix } from './captureOrdinaryGainHistoryPrefix';
import { flushPendingGainRecordingHistory } from './flushPendingGainRecordingHistory';

export function capturePendingGainRecordingFlush(laneId: string): () => void {
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
    let completeOrdinaryPrefix: (() => void) | undefined;
    if (lane) {
        completeOrdinaryPrefix = captureOrdinaryGainHistoryPrefix(laneId, {
            points: lane.points,
            comp: lane.writePassComp ?? null,
        });
    }
    return () => {
        flushPendingGainRecordingHistory(laneId, completeOrdinaryPrefix);
    };
}
