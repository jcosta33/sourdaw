import { valuesEqual } from '#/utils/structuralEquality';

import { type OrdinaryGainRecordingSegment } from '../../models/AutomationRecordingHistory';

import { commitRecordingLaneHistory } from './commitRecordingLaneHistory';
import { pendingOrdinaryGainHistory } from './recordingSessionState';

export function commitOrdinaryGainHistoryPrefix(laneId: string, prefix: readonly OrdinaryGainRecordingSegment[]): void {
    for (const segment of prefix) {
        if (valuesEqual(segment.beforePoints, segment.afterPoints)) {
            continue;
        }
        commitRecordingLaneHistory([{ laneId, beforePoints: segment.beforePoints, afterPoints: segment.afterPoints }]);
    }
    pendingOrdinaryGainHistory.delete(laneId);
}
