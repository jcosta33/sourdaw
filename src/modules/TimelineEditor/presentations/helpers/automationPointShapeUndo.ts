import { automationStore } from '#/modules/Automation/stores';
import { findFollowerLaneRefusal, replaceAutomationLanePoints } from '#/modules/Automation/useCases';
import { pushUndoEntry } from '#/modules/Command/useCases';

import { type AutomationPoint } from '../../models/AutomationViewTypes';

import { refuseLinkedAutomationLaneEdit } from './refuseLinkedAutomationLaneEdit';

/** A curve edit on one beat reaches every point this close to it. */
export const pointsSharingCurveEdit = (points: readonly AutomationPoint[], beat: number): AutomationPoint[] =>
    points.filter((point) => Math.abs(point.beat - beat) < 0.05);

const readLanePoints = (laneId: string): readonly AutomationPoint[] =>
    automationStore.value?.lanes.find((lane) => lane.id === laneId)?.points ?? [];

// Curve edits never move a point, so beat and value still find one that has no id.
const isSamePoint = (first: AutomationPoint, second: AutomationPoint): boolean => {
    if (first.id !== undefined) {
        return first.id === second.id;
    }
    return first.beat === second.beat && first.value === second.value;
};

const hasSameShape = (first: AutomationPoint, second: AutomationPoint): boolean =>
    first.curve === second.curve && first.tension === second.tension;

/** Gives each point named in `shapes` that curve and tension, leaving everything else as it is. */
export function writePointShapes(laneId: string, shapes: readonly AutomationPoint[]): void {
    if (findFollowerLaneRefusal(laneId) !== null) {
        return;
    }
    const current = readLanePoints(laneId);
    const next = current.map((point) => {
        const shape = shapes.find((candidate) => isSamePoint(candidate, point));
        if (shape === undefined || hasSameShape(shape, point)) {
            return point;
        }
        return { ...point, curve: shape.curve, tension: shape.tension };
    });
    if (next.some((point, index) => point !== current[index])) {
        replaceAutomationLanePoints({ laneId, points: next });
    }
}

/** One undo entry for the points of `before` whose curve or tension differ now; none when none do. */
export function pushPointShapeUndo(label: string, laneId: string, before: readonly AutomationPoint[]): void {
    const after = readLanePoints(laneId).filter((point) =>
        before.some((prior) => isSamePoint(prior, point) && !hasSameShape(prior, point))
    );
    if (after.length === 0 || refuseLinkedAutomationLaneEdit(laneId)) {
        return;
    }

    const restore = (shapes: readonly AutomationPoint[]): void => {
        if (refuseLinkedAutomationLaneEdit(laneId)) {
            return;
        }
        writePointShapes(laneId, shapes);
    };
    pushUndoEntry(
        label,
        () => restore(before),
        () => restore(after)
    );
}
