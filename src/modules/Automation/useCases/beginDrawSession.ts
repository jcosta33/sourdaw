import { automationStore } from '../stores/automationStore';

import { automationDrawModeState } from './automationDrawMode';
import { captureOrdinaryGainHistoryPrefix } from './automationRecording/captureOrdinaryGainHistoryPrefix';

/**
 * Begin a draw-mode painting session. Returns false when the lane is missing
 * or follows another automation lane.
 */
export function beginDrawSession(laneId: string, gridResolution: number, constrainHorizontal: boolean): boolean {
    const state = automationStore.value;
    if (!state) {
        return false;
    }

    const lane = state.lanes.find((candidateLane) => candidateLane.id === laneId);
    if (!lane || Boolean(lane.linkedLaneId)) {
        return false;
    }

    const completeOrdinaryPrefix = captureOrdinaryGainHistoryPrefix(laneId, {
        points: lane.points,
        comp: lane.writePassComp ?? null,
    });

    automationDrawModeState.activeSession = {
        laneId,
        gridResolution,
        constrainHorizontal,
        initialValue: null,
        drawnBeats: new Set(),
        previousPoints: [...lane.points],
        completeOrdinaryPrefix: completeOrdinaryPrefix ?? null,
        pendingState: null,
        rafId: null,
    };
    return true;
}
