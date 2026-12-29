import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { normalizeWarpState } from '../../stores/clipSatelliteState';

type WarpStatePayload = Extract<AppAction, { type: 'setClipWarpState' }>['payload'];

function areWarpLegsValid(forward: WarpStatePayload, inverse: WarpStatePayload, redo: WarpStatePayload): boolean {
    if (inverse.clipId !== forward.clipId || redo.clipId !== forward.clipId) {
        return false;
    }
    const next = normalizeWarpState(forward.warpState);
    return (
        valuesEqual(inverse.expectedWarpState, next) &&
        valuesEqual(redo.warpState, next) &&
        valuesEqual(inverse.warpState, redo.expectedWarpState)
    );
}

/**
 * Keeps a clip warp entry only when its guarded pair reverses the normalized forward warp write,
 * or when the forward recorded no undo at all (`inverseAction: null` with no redo).
 */
export function isSetClipWarpStateSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'setClipWarpState') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'setClipWarpState' || redoAction?.type !== 'setClipWarpState') {
        return false;
    }
    return areWarpLegsValid(action.payload, inverseAction.payload, redoAction.payload);
}
