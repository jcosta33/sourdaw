import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationLane } from '../../models/Automation';

import { commitRecordingLaneHistory } from './commitRecordingLaneHistory';
import { captureOrdinaryGainHistoryPrefix } from './ordinaryGainRecordingHistory';
import { laneBaselines } from './recordingSessionState';
import { writePassCompBaselines } from './writePassCompBaselines';

export function captureGainRecordingHistoryBoundary(lane: AutomationLane): (() => void) | undefined {
    const segment = writePassCompBaselines.get(lane.id);
    const baseline = laneBaselines.get(lane.id);
    if (
        lane.parameterId !== 'gain' ||
        lane.clipId !== undefined ||
        segment === undefined ||
        baseline === undefined ||
        !valuesEqual(segment.afterPoints, lane.points) ||
        !valuesEqual(segment.afterComp, lane.writePassComp ?? null)
    ) {
        return undefined;
    }

    const completeOrdinaryPrefix = captureOrdinaryGainHistoryPrefix(lane.id, segment);
    return () => {
        if (writePassCompBaselines.get(lane.id) !== segment || laneBaselines.get(lane.id) !== baseline) {
            return;
        }
        completeOrdinaryPrefix();
        commitRecordingLaneHistory([
            {
                laneId: lane.id,
                beforePoints: segment.beforePoints,
                afterPoints: segment.afterPoints,
                comp: { before: segment.beforeComp, after: segment.afterComp },
            },
        ]);
        writePassCompBaselines.delete(lane.id);
        laneBaselines.delete(lane.id);
    };
}
