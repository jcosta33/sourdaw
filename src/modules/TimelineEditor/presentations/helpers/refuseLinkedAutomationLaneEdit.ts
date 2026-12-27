import { findFollowerLaneRefusal } from '#/modules/Automation/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

/**
 * Refuses a timeline edit gesture when the target automation lane follows
 * another lane: warns once and returns true so the caller drops the gesture
 * before touching the store or pushing an undo entry.
 */
export function refuseLinkedAutomationLaneEdit(laneId: string): boolean {
    const refusal = findFollowerLaneRefusal(laneId, 'edit');
    if (refusal === null) {
        return false;
    }
    notifyUser(refusal, 'warning');
    return true;
}
