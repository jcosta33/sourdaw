import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { clampTrackPan } from '../../useCases/setTrackGainPan/clampTrackPan';

import { sessionEntryAgreesOnAutomationRecordingPolicy } from '../automationRecordingPolicy';

type PanPayload = Extract<AppAction, { type: 'setTrackPan' }>['payload'];

function matchesPanLegs(forward: PanPayload, inverse: PanPayload, redo: PanPayload): boolean {
    if (inverse.trackId !== forward.trackId || redo.trackId !== forward.trackId) {
        return false;
    }
    const written = clampTrackPan(forward.pan);
    return (
        Object.is(inverse.expectedPan, written) &&
        Object.is(redo.pan, written) &&
        Object.is(inverse.pan, redo.expectedPan)
    );
}

/**
 * Composes the automation-recording policy agreement rule with same-track, guarded pan reversal legs.
 * `describe` clamps the written pan but restores the prior stored pan verbatim.
 */
export function isSetTrackPanSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (!sessionEntryAgreesOnAutomationRecordingPolicy(entry)) {
        return false;
    }
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'setTrackPan') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'setTrackPan' || redoAction?.type !== 'setTrackPan') {
        return false;
    }
    return matchesPanLegs(action.payload, inverseAction.payload, redoAction.payload);
}
