import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationLane } from '../../models/Automation';

import { captureOrdinaryGainHistoryPrefix } from './captureOrdinaryGainHistoryPrefix';
import { commitRecordingLaneHistory } from './commitRecordingLaneHistory';
import { laneBaselines } from './recordingSessionState';
import { writePassCompBaselines } from './writePassCompBaselines';

export function captureGainRecordingHistoryBoundary(lane: AutomationLane): (() => void) | undefined {
    if (lane.parameterId !== 'gain' || lane.clipId !== undefined) {
        return undefined;
    }
    const currentComp = lane.writePassComp ?? null;
    const ordinaryOnly = captureOrdinaryGainHistoryPrefix(lane.id, { points: lane.points, comp: currentComp });
    const segment = writePassCompBaselines.get(lane.id);
    const baseline = laneBaselines.get(lane.id);
    if (
        segment === undefined ||
        baseline === undefined ||
        !valuesEqual(segment.afterPoints, lane.points) ||
        !valuesEqual(segment.afterComp, currentComp)
    ) {
        return ordinaryOnly;
    }

    const completeOrdinaryPrefix = captureOrdinaryGainHistoryPrefix(lane.id, {
        points: segment.beforePoints,
        comp: segment.beforeComp,
    });
    return () => {
        if (writePassCompBaselines.get(lane.id) !== segment || laneBaselines.get(lane.id) !== baseline) {
            return;
        }
        completeOrdinaryPrefix?.();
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
