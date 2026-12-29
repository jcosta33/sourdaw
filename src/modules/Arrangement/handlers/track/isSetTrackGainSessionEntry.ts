import { resolveLevelFields, TRACK_FADER_LAW } from '#/utils/audioLevelLaw';
import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { clampTrackGain } from '../../useCases/setTrackGainPan/clampTrackGain';
import { sessionEntryAgreesOnAutomationRecordingPolicy } from '../automationRecordingPolicy';

type GainPayload = Extract<AppAction, { type: 'setTrackGain' }>['payload'];

function hasLinearLegFields(inverse: GainPayload, redo: GainPayload): boolean {
    return (
        inverse.gain !== undefined &&
        redo.gain !== undefined &&
        inverse.gainDb === undefined &&
        inverse.deltaDb === undefined &&
        redo.gainDb === undefined &&
        redo.deltaDb === undefined
    );
}

function matchesForwardWrittenGain(forward: GainPayload, legWritten: number): boolean {
    // Relative dB resolves against the unclamped pre-write gain, which the linear inverse does not retain.
    if (forward.deltaDb !== undefined) {
        return true;
    }
    const requested = resolveLevelFields(
        { linear: forward.gain, absoluteDb: forward.gainDb },
        forward.expectedGain,
        TRACK_FADER_LAW
    );
    return requested.ok && Object.is(clampTrackGain(requested.linear), legWritten);
}

function matchesGainLegs(forward: GainPayload, inverse: GainPayload, redo: GainPayload): boolean {
    if (inverse.trackId !== forward.trackId || redo.trackId !== forward.trackId) {
        return false;
    }
    if (!hasLinearLegFields(inverse, redo)) {
        return false;
    }
    return (
        Object.is(inverse.expectedGain, redo.gain) &&
        Object.is(inverse.gain, redo.expectedGain) &&
        matchesForwardWrittenGain(forward, inverse.expectedGain)
    );
}

/**
 * Composes the automation-recording policy agreement rule with same-track, linear, guarded reversal
 * leg checks matching `handleSetTrackGain.describe`.
 */
export function isSetTrackGainSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (!sessionEntryAgreesOnAutomationRecordingPolicy(entry)) {
        return false;
    }
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'setTrackGain') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'setTrackGain' || redoAction?.type !== 'setTrackGain') {
        return false;
    }
    return matchesGainLegs(action.payload, inverseAction.payload, redoAction.payload);
}
