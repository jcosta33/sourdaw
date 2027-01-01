import { automationStore } from '../stores/automationStore';

import { automationDrawModeState } from './automationDrawMode';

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

    automationDrawModeState.activeSession = {
        laneId,
        gridResolution,
        constrainHorizontal,
        initialValue: null,
        drawnBeats: new Set(),
        previousPoints: [...lane.points],
        pendingState: null,
        rafId: null,
    };
    return true;
}
