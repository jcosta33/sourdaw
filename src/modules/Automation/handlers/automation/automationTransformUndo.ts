import { FADER_MAX_GAIN } from '#/utils/audioLevelLaw';
import {
    type AppAction,
    type HandlerDescribeResult,
    type HandlerExecutionResult,
    type HandlerValidationContext,
} from '#/utils/handlerContract';

import { type AutomationPointSnapshot } from '../../events/automationSnapshots';
import { createAutomationLane, type AutomationLane, type AutomationPoint } from '../../models/Automation';
import { insertAutomationPointAtBeat } from '../../services/insertAutomationPointAtBeat';
import { automationParameterRangePort } from '../../useCases/automation/automationParameterRangeDependencies';
import { findFollowerLaneRefusal } from '../../useCases/automation/findFollowerLaneRefusal';
import { transformAutomationPoints } from '../../useCases/automation/transformAutomationPoints';
import { getAutomationStoreState } from '../../useCases/getAutomationStoreState';

import { automationPointSnapshotsMatch } from './automationPointSnapshotsMatch';
import { isRestorableAutomationPointSet } from './validateRangeWriteSessionEntries';

type GuardedTransformAction = {
    payload: {
        laneId: string;
        expectedPoints?: readonly AutomationPointSnapshot[];
    };
};

type TransformSpec = Parameters<typeof transformAutomationPoints>[1];

export type ProjectedTransformLane = {
    readonly lane: AutomationLane | undefined;
    readonly projectable: boolean;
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

function cloneLane(lane: AutomationLane): AutomationLane {
    return {
        ...lane,
        points: lane.points.map(clonePoint),
    };
}

function createProjectedLane(payload: Extract<AppAction, { type: 'addAutomationLane' }>['payload']): AutomationLane {
    let parameterRange: { minValue: number; maxValue: number } | null = null;
    if (payload.parameterId !== 'gain' && payload.parameterId !== 'pan') {
        parameterRange = automationParameterRangePort.read()({
            trackId: payload.trackId,
            parameterTargetId: payload.parameterId,
        });
    }
    let minValue = 0;
    if (parameterRange !== null) {
        minValue = parameterRange.minValue;
    } else if (payload.parameterId === 'pan') {
        minValue = -1;
    }
    let maxValue = 1;
    if (parameterRange !== null) {
        maxValue = parameterRange.maxValue;
    } else if (payload.parameterId === 'gain') {
        maxValue = FADER_MAX_GAIN;
    }
    return {
        ...createAutomationLane(payload.trackId, payload.parameterId, payload.parameterName, minValue, maxValue),
        id: payload.laneId ?? '',
    };
}

function projectAddPoint(
    lane: AutomationLane,
    payload: Extract<AppAction, { type: 'addAutomationPoint' }>['payload']
): ProjectedTransformLane {
    if (payload.value === undefined || !Number.isFinite(payload.value)) {
        return { lane, projectable: false };
    }
    const point: AutomationPoint = {
        beat: payload.beat,
        value: payload.value,
        curve: payload.curve ?? 'linear',
        tension: payload.tension ?? 0,
    };
    if (payload.pointId !== undefined) {
        point.id = payload.pointId;
    }
    if (payload.stairSteps !== undefined) {
        point.stairSteps = payload.stairSteps;
    }
    if (payload.cp1 !== undefined) {
        point.cp1 = { x: payload.cp1.x, y: payload.cp1.y };
    }
    if (payload.cp2 !== undefined) {
        point.cp2 = { x: payload.cp2.x, y: payload.cp2.y };
    }
    return { lane: { ...lane, points: insertAutomationPointAtBeat(lane.points, point) }, projectable: true };
}

function projectRemovePoint(
    lane: AutomationLane,
    payload: Extract<AppAction, { type: 'removeAutomationPoint' }>['payload']
): ProjectedTransformLane {
    if (payload.pointId !== undefined) {
        return {
            lane: { ...lane, points: lane.points.filter((point) => point.id !== payload.pointId) },
            projectable: true,
        };
    }
    const target = lane.points[payload.pointIndex];
    if (!target) {
        return { lane, projectable: true };
    }
    return {
        lane: { ...lane, points: lane.points.filter((point) => point.beat !== target.beat) },
        projectable: true,
    };
}

function readTransformSpec(candidate: AppAction, laneId: string): TransformSpec | null {
    if (
        !('payload' in candidate) ||
        candidate.payload === undefined ||
        !('laneId' in candidate.payload) ||
        candidate.payload.laneId !== laneId
    ) {
        return null;
    }
    if (candidate.type === 'scaleAutomation') {
        return { type: 'scale', factor: candidate.payload.factor, anchor: candidate.payload.anchor };
    }
    if (candidate.type === 'stretchAutomation') {
        return { type: 'stretch', factor: candidate.payload.factor, anchorBeat: candidate.payload.anchorBeat };
    }
    if (candidate.type === 'thinAutomation') {
        return { type: 'thin', tolerance: candidate.payload.tolerance };
    }
    if (candidate.type === 'quantizeAutomation') {
        return { type: 'quantize', gridSize: candidate.payload.gridSize };
    }
    if (candidate.type === 'invertAutomation') {
        return { type: 'invert' };
    }
    if (candidate.type === 'reverseAutomation') {
        return { type: 'reverse' };
    }
    return null;
}

function isUnprojectableLaneMutation(lane: AutomationLane, candidate: AppAction, laneId: string): boolean {
    if (candidate.type === 'insertAutomationLanePoints' && candidate.payload.laneId === laneId) {
        return true;
    }
    return (
        candidate.type === 'automateParameterRange' &&
        !lane.clipId &&
        candidate.payload.trackId === lane.trackId &&
        candidate.payload.parameterId === lane.parameterId
    );
}

function projectLaneMutation(lane: AutomationLane, candidate: AppAction, laneId: string): ProjectedTransformLane {
    if (isUnprojectableLaneMutation(lane, candidate, laneId)) {
        return { lane, projectable: false };
    }
    if (candidate.type === 'restoreAutomationLanePoints' && candidate.payload.laneId === laneId) {
        if (!isRestorableAutomationPointSet(candidate.payload.points)) {
            return { lane, projectable: false };
        }
        return { lane: { ...lane, points: candidate.payload.points.map(clonePoint) }, projectable: true };
    }
    if (candidate.type === 'addAutomationPoint' && candidate.payload.laneId === laneId) {
        return projectAddPoint(lane, candidate.payload);
    }
    if (candidate.type === 'removeAutomationPoint' && candidate.payload.laneId === laneId) {
        return projectRemovePoint(lane, candidate.payload);
    }
    const spec = readTransformSpec(candidate, laneId);
    if (spec !== null) {
        return { lane: { ...lane, points: transformAutomationPoints(lane, spec) }, projectable: true };
    }
    return { lane, projectable: true };
}

/**
 * Project a lane through earlier members of the current batch so transform
 * inverses and `expectedPoints` guards describe what execute will actually see.
 */
export function projectLaneForTransform(laneId: string, context?: HandlerValidationContext): ProjectedTransformLane {
    const liveLane = getAutomationStoreState()?.lanes.find((candidate) => candidate.id === laneId);
    let current: ProjectedTransformLane = {
        lane: liveLane ? cloneLane(liveLane) : undefined,
        projectable: true,
    };
    if (!context) {
        return current;
    }
    for (const candidate of context.actions.slice(0, context.actionIndex)) {
        if (candidate.type === 'addAutomationLane' && candidate.payload.laneId === laneId && !current.lane) {
            current = { lane: createProjectedLane(candidate.payload), projectable: true };
            continue;
        }
        if (candidate.type === 'removeAutomationLane' && candidate.payload.laneId === laneId) {
            current = { lane: undefined, projectable: true };
            continue;
        }
        if (!current.lane) {
            continue;
        }
        current = projectLaneMutation(current.lane, candidate, laneId);
        if (!current.projectable) {
            return current;
        }
    }
    return current;
}

function describeLaneSnapshotUndo(
    lane: AutomationLane | undefined,
    laneId: string,
    label: string,
    transform: TransformSpec
): HandlerDescribeResult {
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

/** Capture both sides of a lane transform so an old inverse can reject stale state. */
export function describeLaneTransformUndo(
    laneId: string,
    label: string,
    transform: TransformSpec
): HandlerDescribeResult {
    const lane = getAutomationStoreState()?.lanes.find((candidate) => candidate.id === laneId);
    return describeLaneSnapshotUndo(lane, laneId, label, transform);
}

/** Capture both sides of a lane transform and stamp `expectedPoints` on the forward action for guarded redo. */
export function describeGuardedLaneTransformUndo(
    action: GuardedTransformAction,
    label: string,
    transform: TransformSpec,
    context?: HandlerValidationContext
): HandlerDescribeResult {
    const projected = projectLaneForTransform(action.payload.laneId, context);
    if (!projected.projectable) {
        return { label };
    }
    const result = describeLaneSnapshotUndo(projected.lane, action.payload.laneId, label, transform);
    const isRecordedReplay = context?.recordedRedo !== undefined || context?.replaysRecordedHistory === true;
    if (projected.lane && !isRecordedReplay && action.payload.expectedPoints === undefined) {
        action.payload.expectedPoints = projected.lane.points.map(clonePoint);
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
