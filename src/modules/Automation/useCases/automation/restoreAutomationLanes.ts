import { resolveCapturedInsertionIndex } from '#/utils/resolveCapturedInsertionIndex';

import { type AutomationLane } from '../../models/Automation';
import { is_exact_automation_lane, automationStore } from '../../stores/automationStore';

/** Puts lanes back beside their `capturedLaneOrder` neighbours, or at the end without one. */
export function restoreAutomationLanes(laneSnapshots: readonly unknown[], capturedLaneOrder?: readonly string[]): void {
    if (laneSnapshots.length === 0) {
        return;
    }

    const state = automationStore.value;
    if (!state) {
        return;
    }

    const validLaneSnapshots: AutomationLane[] = [];
    for (let index = 0; index < laneSnapshots.length; index += 1) {
        if (!Object.hasOwn(laneSnapshots, index)) {
            return;
        }

        const laneSnapshot = laneSnapshots[index];
        if (!is_exact_automation_lane(laneSnapshot)) {
            return;
        }

        validLaneSnapshots.push(laneSnapshot);
    }

    const existingLaneIds = new Set(state.lanes.map((lane) => lane.id));
    const lanesToRestore = validLaneSnapshots.filter((lane) => !existingLaneIds.has(lane.id));
    if (lanesToRestore.length === 0) {
        return;
    }

    const lanes = [...state.lanes];
    for (const lane of lanesToRestore) {
        const laneIds = lanes.map((candidate) => candidate.id);
        lanes.splice(resolveCapturedInsertionIndex(laneIds, lane.id, capturedLaneOrder), 0, lane);
    }
    automationStore.set({ lanes });
}
