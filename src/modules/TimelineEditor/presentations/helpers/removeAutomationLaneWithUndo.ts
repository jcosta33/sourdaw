import { automationStore } from '#/modules/Automation/stores';
import { removeAutomationLane, restoreAutomationLanes } from '#/modules/Automation/useCases';
import { pushUndoEntry } from '#/modules/Command/useCases';

/**
 * Removes an automation lane and records one undo step that restores the exact
 * lane — points, range and settings included — at its former position.
 *
 * The `removeAutomationLane` AppAction is an inverse-only handler (`undoable: false`)
 * whose `execute` refuses lanes holding points it did not create, so a forward
 * user removal pairs the store transition with a callback undo entry, matching
 * the lane row's close gesture.
 */
export function removeAutomationLaneWithUndo(laneId: string): void {
    const state = automationStore.value;
    const lane = state?.lanes.find((candidate) => candidate.id === laneId);
    if (!state || !lane) {
        removeAutomationLane(laneId);
        return;
    }

    const savedLane = structuredClone(lane);
    const capturedLaneOrder = state.lanes.map((candidate) => candidate.id);
    removeAutomationLane(laneId);
    pushUndoEntry(
        'Remove automation lane',
        () => {
            restoreAutomationLanes([savedLane], capturedLaneOrder);
        },
        () => {
            removeAutomationLane(laneId);
        }
    );
}
