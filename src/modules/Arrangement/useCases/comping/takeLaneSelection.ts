import { type AppAction } from '#/utils/handlerContract';

import { type TakeLane } from '../../models/TakeLane';
import { type TakeLaneStoreState } from '../../stores/takeLaneStore';

type SelectTakeAction = Extract<AppAction, { type: 'selectTake' }>;
type SelectTakePayload = SelectTakeAction['payload'];

type ResolvedTakeLaneSelection = {
    readonly lane: TakeLane;
    readonly selectedTakeId: string | null;
};

function selectedTakeIdsOf(lane: TakeLane): readonly string[] {
    return lane.takes.filter((take) => take.selected).map((take) => take.id);
}

function selectedTakeIdOf(lane: TakeLane): string | null {
    return selectedTakeIdsOf(lane)[0] ?? null;
}

function expectedSelectedTakeMatches(
    lane: TakeLane,
    expectedSelectedTakeId: string | null | undefined,
    selectedTakeId: string | null
): boolean {
    if (expectedSelectedTakeId === undefined) {
        return true;
    }
    if (expectedSelectedTakeId === null) {
        return selectedTakeId === null;
    }
    return lane.takes.some((take) => take.selected && take.id === expectedSelectedTakeId);
}

function hasValidReplayTakeSet(payload: SelectTakePayload): boolean {
    const ids = payload.selectedTakeIds;
    if (ids === undefined) {
        return true;
    }
    if (!Array.isArray(ids)) {
        return false;
    }
    if (!ids.every((id) => typeof id === 'string' && id.length > 0)) {
        return false;
    }
    if (new Set(ids).size !== ids.length) {
        return false;
    }
    return payload.takeId === null ? ids.length === 0 : ids.includes(payload.takeId);
}

function targetSelectedTakeIds(payload: SelectTakePayload): readonly string[] {
    if (payload.selectedTakeIds !== undefined) {
        return payload.selectedTakeIds;
    }
    return payload.takeId === null ? [] : [payload.takeId];
}

function resolveTakeLaneSelection(
    state: TakeLaneStoreState,
    action: SelectTakeAction
): ResolvedTakeLaneSelection | null {
    const matchingLanes = state.lanes.filter((lane) => lane.trackId === action.payload.trackId);
    const lane = matchingLanes.length === 1 ? matchingLanes[0] : undefined;
    if (!lane || (action.payload.expectedLaneId !== undefined && action.payload.expectedLaneId !== lane.id)) {
        return null;
    }

    const selectedTakeId = selectedTakeIdOf(lane);
    if (!expectedSelectedTakeMatches(lane, action.payload.expectedSelectedTakeId, selectedTakeId)) {
        return null;
    }
    if (!hasValidReplayTakeSet(action.payload)) {
        return null;
    }
    const targetIds = targetSelectedTakeIds(action.payload);
    if (!targetIds.every((takeId) => lane.takes.some((take) => take.id === takeId))) {
        return null;
    }
    if (action.payload.takeId === null) {
        if (action.payload.expectedLaneId !== lane.id || action.payload.expectedSelectedTakeId === undefined) {
            return null;
        }
        return { lane, selectedTakeId };
    }
    return { lane, selectedTakeId };
}

function applyTakeLaneSelection(state: TakeLaneStoreState, action: SelectTakeAction): TakeLaneStoreState | null {
    const resolved = resolveTakeLaneSelection(state, action);
    if (!resolved) {
        return null;
    }
    const targetIds = new Set(targetSelectedTakeIds(action.payload));
    return {
        lanes: state.lanes.map((lane) => {
            if (lane.id !== resolved.lane.id || lane.trackId !== action.payload.trackId) {
                return lane;
            }
            return {
                ...lane,
                takes: lane.takes.map((take) => {
                    const selected = targetIds.has(take.id);
                    return take.selected === selected ? take : { ...take, selected };
                }),
            };
        }),
    };
}

export const takeLaneSelection = {
    apply: applyTakeLaneSelection,
    resolve: resolveTakeLaneSelection,
    selectedTakeIds: selectedTakeIdsOf,
    targetSelectedTakeIds,
    hasValidReplayTakeSet,
};
