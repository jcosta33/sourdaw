import { type HandlerDescribeResult, type HandlerExecutionResult } from '#/utils/handlerContract';

import { type AutomationPointSnapshot } from '../../events/automationSnapshots';
import { type AutomationPoint } from '../../models/Automation';
import { transformAutomationPoints } from '../../useCases/automation/transformAutomationPoints';
import { getAutomationStoreState } from '../../useCases/getAutomationStoreState';

import { automationPointSnapshotsMatch } from './automationPointSnapshotsMatch';
import { findFollowerLaneRefusal } from './followerLaneRefusal';
import { isRestorableAutomationPointSet } from './validateRangeWriteSessionEntries';

type GuardedTransformAction = {
    payload: {
        laneId: string;
        expectedPoints?: readonly AutomationPointSnapshot[];
    };
};

export function clonePoint(point: AutomationPoint): AutomationPoint {
    const clone: AutomationPoint = {
        beat: point.beat,
        value: point.value,
        curve: point.curve,
        tension: point.tension,
    };
    if (point.id !== undefined) {
        clone.id = point.id;
    }
    if (point.stairSteps !== undefined) {
        clone.stairSteps = point.stairSteps;
    }
    if (point.cp1 !== undefined) {
        clone.cp1 = { x: point.cp1.x, y: point.cp1.y };
    }
    if (point.cp2 !== undefined) {
        clone.cp2 = { x: point.cp2.x, y: point.cp2.y };
    }
    return clone;
}

/** Capture both sides of a lane transform so an old inverse can reject stale state. */
export function describeLaneTransformUndo(
    laneId: string,
    label: string,
    transform: Parameters<typeof transformAutomationPoints>[1]
): HandlerDescribeResult {
    const state = getAutomationStoreState();
    const lane = state?.lanes.find((candidate) => candidate.id === laneId);
    if (!lane) {
        return { label };
    }
    const points = lane.points.map(clonePoint);
    const expectedPoints = transformAutomationPoints(lane, transform).map(clonePoint);
    return {
        label,
        inverseAction: {
            type: 'restoreAutomationLanePoints',
            payload: { laneId, points, expectedPoints },
        },
    };
}

/** Capture both sides of a lane transform and stamp `expectedPoints` on the forward action for guarded redo. */
export function describeGuardedLaneTransformUndo(
    action: GuardedTransformAction,
    label: string,
    transform: Parameters<typeof transformAutomationPoints>[1]
): HandlerDescribeResult {
    const lane = getAutomationStoreState()?.lanes.find((candidate) => candidate.id === action.payload.laneId);
    const result = describeLaneTransformUndo(action.payload.laneId, label, transform);
    if (lane && action.payload.expectedPoints === undefined) {
        action.payload.expectedPoints = lane.points.map(clonePoint);
    }
    return result;
}

export function validateTransformAction(action: GuardedTransformAction): boolean {
    return (
        !Object.hasOwn(action.payload, 'expectedPoints') ||
        isRestorableAutomationPointSet(action.payload.expectedPoints)
    );
}

export function canReapplyTransformAfterDivergence(action: GuardedTransformAction): boolean {
    return (
        Object.hasOwn(action.payload, 'expectedPoints') && isRestorableAutomationPointSet(action.payload.expectedPoints)
    );
}

export function isTransformExpectedPointsDiverged(action: GuardedTransformAction): boolean {
    if (!Object.hasOwn(action.payload, 'expectedPoints')) {
        return false;
    }
    if (!isRestorableAutomationPointSet(action.payload.expectedPoints)) {
        return true;
    }
    const lane = getAutomationStoreState()?.lanes.find((candidate) => candidate.id === action.payload.laneId);
    return !lane || !automationPointSnapshotsMatch(lane.points, action.payload.expectedPoints);
}

export function findTransformConflict(action: GuardedTransformAction): HandlerExecutionResult | null {
    const followerRefusal = findFollowerLaneRefusal(action.payload.laneId);
    if (followerRefusal) {
        return { status: 'conflict', reason: followerRefusal };
    }
    if (isTransformExpectedPointsDiverged(action)) {
        return { status: 'conflict' };
    }
    return null;
}
