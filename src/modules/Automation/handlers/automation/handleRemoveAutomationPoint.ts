import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { type AutomationPointSnapshot } from '../../events/automationSnapshots';
import { type AutomationLane, type AutomationPoint } from '../../models/Automation';
import { is_exact_automation_point } from '../../stores/automationStore';
import { removeAutomationPoint } from '../../useCases/automation/removeAutomationPoint';
import { removeAutomationPointById } from '../../useCases/automation/removeAutomationPointById';
import { getAutomationStoreState } from '../../useCases/getAutomationStoreState';

import { automationPointSnapshotsMatch } from './automationPointSnapshotsMatch';
import { clonePoint, projectLaneForTransform } from './automationTransformUndo';
import { captureRecordingLaneEditValidation } from './captureRecordingLaneEditValidation';
import {
    isRemoveAutomationPointPayload,
    isRemoveAutomationPointSessionEntry,
} from './validateAutomationPointSessionEntries';

type RemoveAutomationPointPayload = {
    laneId: string;
    pointIndex: number;
    pointId?: string;
    expectedPoint?: AutomationPointSnapshot;
};

function isNonEmptyPointId(pointId: unknown): pointId is string {
    return typeof pointId === 'string' && pointId.length > 0;
}

function hasValidOptionalPointId(payload: RemoveAutomationPointPayload): boolean {
    return payload.pointId === undefined || isNonEmptyPointId(payload.pointId);
}

function hasValidOptionalExpectedPoint(payload: RemoveAutomationPointPayload): boolean {
    if (payload.expectedPoint === undefined) {
        return true;
    }
    return (
        is_exact_automation_point(payload.expectedPoint) &&
        (payload.pointId === undefined || payload.expectedPoint.id === payload.pointId)
    );
}

function targetMatchesExpectedPoint(
    point: AutomationPoint,
    expectedPoint: AutomationPointSnapshot,
    payloadPointId: string | undefined
): boolean {
    if (payloadPointId === undefined && expectedPoint.id === undefined) {
        const withoutId = clonePoint(point);
        delete withoutId.id;
        return automationPointSnapshotsMatch([withoutId], [expectedPoint]);
    }
    return automationPointSnapshotsMatch([point], [expectedPoint]);
}

function getTargetPointFromLane(
    lane: AutomationLane | undefined,
    payload: RemoveAutomationPointPayload
): AutomationPoint | undefined {
    if (!lane) {
        return undefined;
    }
    if (payload.pointId !== undefined) {
        if (!isNonEmptyPointId(payload.pointId)) {
            return undefined;
        }
        return lane.points.find((point) => point.id === payload.pointId);
    }
    if (payload.pointIndex < 0 || payload.pointIndex >= lane.points.length) {
        return undefined;
    }
    return lane.points[payload.pointIndex];
}

function getTargetPoint(payload: RemoveAutomationPointPayload): AutomationPoint | undefined {
    const state = getAutomationStoreState();
    const lane = state?.lanes.find((candidate) => candidate.id === payload.laneId);
    return getTargetPointFromLane(lane, payload);
}

function createAddAutomationPointInversePayload(
    laneId: string,
    point: NonNullable<ReturnType<typeof getTargetPoint>>
): Extract<AppAction, { type: 'addAutomationPoint' }>['payload'] {
    const inversePayload: Extract<AppAction, { type: 'addAutomationPoint' }>['payload'] = {
        laneId,
        beat: point.beat,
        value: point.value,
        curve: point.curve,
        tension: point.tension,
    };
    if (point.id !== undefined) {
        inversePayload.pointId = point.id;
    }
    if (point.stairSteps !== undefined) {
        inversePayload.stairSteps = point.stairSteps;
    }
    if (point.cp1 !== undefined) {
        inversePayload.cp1 = point.cp1;
    }
    if (point.cp2 !== undefined) {
        inversePayload.cp2 = point.cp2;
    }
    return inversePayload;
}

export const handleRemoveAutomationPoint = createHandler<'removeAutomationPoint'>({
    canReportConflict: true,
    // An identified point that is already gone, or that an earlier member of the batch adds, needs
    // no admission from the store: removing it can only ever remove that point, and a point that
    // is gone leaves nothing to remove, so execute writes nothing. An index names whichever point
    // sits in that slot, so a missing one is refused.
    validate: (action, context) => {
        if (!hasValidOptionalPointId(action.payload) || !hasValidOptionalExpectedPoint(action.payload)) {
            return false;
        }
        if (isNonEmptyPointId(action.payload.pointId)) {
            return true;
        }
        const projected = projectLaneForTransform(action.payload.laneId, context);
        if (!projected.projectable) {
            return true;
        }
        return projected.lane !== undefined && getTargetPointFromLane(projected.lane, action.payload) !== undefined;
    },
    // An identified point or one pinned by expectedPoint survives divergence as the same point; an
    // unguarded index names whichever point a concurrent edit has moved into that slot.
    canReapplyAfterDivergence: (action) =>
        hasValidOptionalPointId(action.payload) &&
        hasValidOptionalExpectedPoint(action.payload) &&
        (isNonEmptyPointId(action.payload.pointId) || action.payload.expectedPoint !== undefined),
    // Dispatch stops at `isNoop` for an identified point that is already gone so a grouped undo
    // skips it instead of aborting the batch on `{ status: 'no-write' }`; direct callers still
    // reach `execute`.
    isNoop: (action) =>
        hasValidOptionalExpectedPoint(action.payload) &&
        isNonEmptyPointId(action.payload.pointId) &&
        getTargetPoint(action.payload) === undefined,
    execute: (action, context) => {
        if (!hasValidOptionalPointId(action.payload) || !hasValidOptionalExpectedPoint(action.payload)) {
            return { status: 'conflict' };
        }
        const point = getTargetPoint(action.payload);
        if (!point) {
            return isNonEmptyPointId(action.payload.pointId) ? { status: 'no-write' } : { status: 'conflict' };
        }
        if (
            action.payload.expectedPoint !== undefined &&
            !targetMatchesExpectedPoint(point, action.payload.expectedPoint, action.payload.pointId)
        ) {
            return { status: 'conflict' };
        }
        const finishRecording = captureRecordingLaneEditValidation(
            action.payload.laneId,
            context,
            'The automation lane changed before its point removal could be applied.'
        );
        if (isNonEmptyPointId(action.payload.pointId)) {
            removeAutomationPointById(action.payload.laneId, action.payload.pointId);
        } else {
            removeAutomationPoint(action.payload.laneId, point.beat);
        }
        const points = getAutomationStoreState()?.lanes.find((lane) => lane.id === action.payload.laneId)?.points ?? [];
        return { status: 'written', commitValidation: finishRecording?.(points) };
    },
    // Runs PRE-execute (see executeAppAction). The inverse of removing a point is
    // re-adding it. `removeAutomationPoint` deletes every point at the target beat,
    // so re-adding a single point is only a faithful inverse when that beat is unique
    // in the lane — otherwise sibling points at the same beat would be lost on undo
    // and could not be restored. When duplicates exist we omit the inverse rather than
    // emit a lossy one.
    describe: (action, context) => {
        const projected = projectLaneForTransform(action.payload.laneId, context);
        if (!projected.projectable) {
            return { label: 'Remove automation point' };
        }
        const lane = projected.lane;
        const point = getTargetPointFromLane(lane, action.payload);
        if (!lane || !point) {
            return { label: 'Remove automation point' };
        }
        const beatDuplicated = lane.points.filter((candidate) => candidate.beat === point.beat).length > 1;
        if (!action.payload.pointId && beatDuplicated) {
            return { label: 'Remove automation point' };
        }
        if (lane.linkedLaneId) {
            const pointIndex = lane.points.indexOf(point);
            const equalBeatIndex = lane.points
                .slice(0, pointIndex)
                .filter((candidate) => candidate.beat === point.beat).length;
            const expectedEqualBeatPoints = lane.points.filter(
                (candidate) => candidate !== point && candidate.beat === point.beat
            );
            const owner: { trackId: string; parameterId: string; linkedLaneId: string; clipId?: string } = {
                trackId: lane.trackId,
                parameterId: lane.parameterId,
                linkedLaneId: lane.linkedLaneId,
            };
            if (lane.clipId !== undefined) {
                owner.clipId = lane.clipId;
            }
            return {
                label: 'Remove automation point',
                inverseAction: {
                    type: 'restoreAutomationPointPresence',
                    payload: {
                        laneId: action.payload.laneId,
                        owner,
                        point,
                        equalBeatIndex,
                        expectedEqualBeatPoints,
                        expectedPresence: 'absent',
                        replacementPresence: 'present',
                    },
                },
                redoAction: {
                    type: 'restoreAutomationPointPresence',
                    payload: {
                        laneId: action.payload.laneId,
                        owner,
                        point,
                        equalBeatIndex,
                        expectedEqualBeatPoints,
                        expectedPresence: 'present',
                        replacementPresence: 'absent',
                    },
                },
            };
        }
        const isRecordedReplay = context?.recordedRedo !== undefined || context?.replaysRecordedHistory === true;
        stampExpectedPointForForwardRemoval(action.payload, point, isRecordedReplay);
        return {
            label: 'Remove automation point',
            inverseAction: {
                type: 'addAutomationPoint',
                payload: createAddAutomationPointInversePayload(action.payload.laneId, point),
            },
        };
    },
    validateSessionActionArguments: isRemoveAutomationPointPayload,
    validateSessionEntry: isRemoveAutomationPointSessionEntry,
    undoable: true,
});

function stampExpectedPointForForwardRemoval(
    payload: RemoveAutomationPointPayload,
    point: AutomationPoint,
    isRecordedReplay: boolean
): void {
    if (!isRecordedReplay && payload.expectedPoint === undefined) {
        payload.expectedPoint = clonePoint(point);
    }
}
