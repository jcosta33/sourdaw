import { buildDuplicatedLane } from '../../services/buildDuplicatedLane';
import { type AutomationLane, automationStore } from '../../stores/automationStore';

/**
 * Clone pre-captured track-level lanes onto a new track id. Each clone gets a
 * fresh lane id and fresh point/object copies (`buildDuplicatedLane`), with no
 * `clipId` property, so track-level exact-shape checks pass and edits to the
 * copy never alias the source.
 */
export function cloneTrackAutomationLanes(
    sourceLanes: readonly AutomationLane[],
    targetTrackId: string
): AutomationLane[] {
    if (sourceLanes.length === 0) {
        return [];
    }

    const state = automationStore.value;
    if (!state) {
        return [];
    }

    const newLanes = sourceLanes.map((lane) => buildDuplicatedLane(lane, targetTrackId));

    automationStore.set({
        lanes: [...state.lanes, ...newLanes],
    });

    return newLanes;
}
