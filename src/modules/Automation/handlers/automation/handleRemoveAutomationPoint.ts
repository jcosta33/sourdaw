import { createHandler } from '#/utils/createHandler';

import { removeAutomationPoint } from '../../useCases/automation/removeAutomationPoint';
import { removeAutomationPointById } from '../../useCases/automation/removeAutomationPointById';
import { getAutomationStoreState } from '../../useCases/getAutomationStoreState';

import {
    isRemoveAutomationPointPayload,
    isRemoveAutomationPointSessionEntry,
} from './validateAutomationPointSessionEntries';

type RemoveAutomationPointPayload = {
    laneId: string;
    pointIndex: number;
    pointId?: string;
};

function getTargetPoint(payload: RemoveAutomationPointPayload) {
    const state = getAutomationStoreState();
    const lane = state?.lanes.find((candidate) => candidate.id === payload.laneId);
    if (!lane) {
        return undefined;
    }
    if (payload.pointId) {
        return lane.points.find((point) => point.id === payload.pointId);
    }
    if (payload.pointIndex < 0 || payload.pointIndex >= lane.points.length) {
        return undefined;
    }
    return lane.points[payload.pointIndex];
}

export const handleRemoveAutomationPoint = createHandler<'removeAutomationPoint'>({
    // An identified point that is already gone, or that an earlier member of the batch adds, needs
    // no admission from the store: removing it can only ever remove that point, and a point that
    // is gone leaves nothing to remove, so execute writes nothing. An index names whichever point
    // sits in that slot, so a missing one is refused.
    validate: (action) => action.payload.pointId !== undefined || getTargetPoint(action.payload) !== undefined,
    // Only an identified point survives divergence as the same point; an index
    // names whichever point a concurrent edit has moved into that slot.
    canReapplyAfterDivergence: (action) => action.payload.pointId !== undefined,
    execute: (action) => {
        const point = getTargetPoint(action.payload);
        if (!point) {
            return;
        }
        if (action.payload.pointId) {
            removeAutomationPointById(action.payload.laneId, action.payload.pointId);
            return;
        }
        removeAutomationPoint(action.payload.laneId, point.beat);
    },
    // Runs PRE-execute (see executeAppAction). The inverse of removing a point is
    // re-adding it. `removeAutomationPoint` deletes every point at the target beat,
    // so re-adding a single point is only a faithful inverse when that beat is unique
    // in the lane — otherwise sibling points at the same beat would be lost on undo
    // and could not be restored. When duplicates exist we omit the inverse rather than
    // emit a lossy one.
    describe: (action) => {
        const state = getAutomationStoreState();
        const lane = state?.lanes.find((candidate) => candidate.id === action.payload.laneId);
        const point = getTargetPoint(action.payload);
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
        return {
            label: 'Remove automation point',
            inverseAction: {
                type: 'addAutomationPoint',
                payload: {
                    laneId: action.payload.laneId,
                    ...(point.id === undefined ? {} : { pointId: point.id }),
                    beat: point.beat,
                    value: point.value,
                    curve: point.curve,
                    tension: point.tension,
                    ...(point.stairSteps === undefined ? {} : { stairSteps: point.stairSteps }),
                    ...(point.cp1 === undefined ? {} : { cp1: point.cp1 }),
                    ...(point.cp2 === undefined ? {} : { cp2: point.cp2 }),
                },
            },
        };
    },
    validateSessionActionArguments: isRemoveAutomationPointPayload,
    validateSessionEntry: isRemoveAutomationPointSessionEntry,
    undoable: true,
});
