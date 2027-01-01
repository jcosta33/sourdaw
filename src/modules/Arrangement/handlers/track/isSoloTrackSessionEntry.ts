import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

type SoloTrackPayload = Extract<AppAction, { type: 'soloTrack' }>['payload'];

function hasGuardedSoloLegs(forward: SoloTrackPayload, inverse: SoloTrackPayload, redo: SoloTrackPayload): boolean {
    if (inverse.expectedSoloed === undefined || redo.expectedSoloed === undefined) {
        return false;
    }
    return (
        Object.is(inverse.expectedSoloed, forward.soloed) &&
        Object.is(redo.soloed, forward.soloed) &&
        Object.is(redo.expectedSoloed, inverse.soloed)
    );
}

function hasManualSoloLegs(forward: SoloTrackPayload, inverse: SoloTrackPayload, redo: SoloTrackPayload): boolean {
    if (inverse.expectedSoloed !== undefined || redo.expectedSoloed !== undefined) {
        return false;
    }
    return Object.is(redo.soloed, forward.soloed);
}

/**
 * A manual solo intentionally describes unguarded legs so exclusive-solo clicks do not strand them;
 * a guarded solo describes guarded legs. Each entry must keep the one shape its forward selected.
 */
export function isSoloTrackSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'soloTrack') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'soloTrack' || redoAction?.type !== 'soloTrack') {
        return false;
    }
    const inverse = inverseAction.payload;
    const redo = redoAction.payload;
    if (inverse.trackId !== action.payload.trackId || redo.trackId !== action.payload.trackId) {
        return false;
    }
    if (action.payload.expectedSoloed === undefined) {
        return hasManualSoloLegs(action.payload, inverse, redo);
    }
    return hasGuardedSoloLegs(action.payload, inverse, redo);
}
