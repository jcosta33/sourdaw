import { elasticAudioStore } from '#/modules/ElasticAudio/stores';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { removeMarkersFromState, toggleMarkerLockInState } from '../../models/WarpMarkerEdits';
import { normalizeWarpState } from '../../stores/clipSatelliteState';
import { getStoredWarpState, getWarpState } from '../../stores/warpStates';
import { prepareManualWarpMarker } from '../../useCases/warp/prepareManualWarpMarker';

import { handleSetClipWarpState } from './handleSetClipWarpState';

type MarkerAction = Extract<
    AppAction,
    { type: 'elasticAddMarker' | 'elasticRemoveMarker' | 'elasticToggleMarkerLock' }
>;
type SetAction = Extract<AppAction, { type: 'setClipWarpState' }>;
type Description = { label: string; inverseAction: SetAction | null; redoAction?: SetAction };
const pending = new WeakMap<object, Description>();

function clipIdFor(action: MarkerAction): string | null {
    return action.type === 'elasticAddMarker' ? action.payload.clipId : (elasticAudioStore.value?.openClipId ?? null);
}

function isNoop(action: MarkerAction): boolean {
    if (action.type === 'elasticAddMarker') {
        return false;
    }
    const clipId = clipIdFor(action);
    return (
        clipId === null || !getStoredWarpState(clipId)?.markers.some((marker) => marker.id === action.payload.markerId)
    );
}

function describe(action: MarkerAction): Description {
    let label = 'Toggle elastic marker lock';
    if (action.type === 'elasticAddMarker') {
        label = 'Add elastic marker';
    }
    if (action.type === 'elasticRemoveMarker') {
        label = 'Remove elastic marker';
    }
    const result: Description = { label, inverseAction: null };
    pending.set(action, result);
    return result;
}

async function execute(action: MarkerAction, context?: HandlerValidationContext) {
    const description = pending.get(action);
    pending.delete(action);
    const clipId = clipIdFor(action);
    if (clipId === null || isNoop(action)) {
        return { status: 'no-write' as const };
    }
    const before = normalizeWarpState(getWarpState(clipId));
    let next;
    if (action.type === 'elasticAddMarker') {
        next = prepareManualWarpMarker(clipId, before, action.payload.localBeat);
    } else if (action.type === 'elasticRemoveMarker') {
        next = removeMarkersFromState(before, [action.payload.markerId]);
    } else {
        next = toggleMarkerLockInState(before, action.payload.markerId);
    }
    if (next === before) {
        return { status: 'no-write' as const };
    }
    const after = normalizeWarpState(next);
    const forward: SetAction = {
        type: 'setClipWarpState',
        payload: { clipId, warpState: after, expectedWarpState: before },
    };
    const result = await handleSetClipWarpState.execute(forward, context);
    if (description && result?.status === 'written') {
        description.inverseAction = {
            type: 'setClipWarpState',
            payload: { clipId, warpState: before, expectedWarpState: after },
        };
        description.redoAction = forward;
    }
    return result;
}

export const handleElasticAddMarker = createHandler<'elasticAddMarker'>({
    execute,
    describe,
    isNoop,
    canReportConflict: true,
    undoable: true,
});
export const handleElasticRemoveMarker = createHandler<'elasticRemoveMarker'>({
    execute,
    describe,
    isNoop,
    canReportConflict: true,
    undoable: true,
});
export const handleElasticToggleMarkerLock = createHandler<'elasticToggleMarkerLock'>({
    execute,
    describe,
    isNoop,
    canReportConflict: true,
    undoable: true,
});
