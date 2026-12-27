import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

type DenoiseAudioPayload = Extract<AppAction, { type: 'setClipDenoiseAudio' }>['payload'];

function isOptionalNonEmptyString(value: unknown): boolean {
    return value === undefined || (typeof value === 'string' && value.length > 0);
}

function isValidAudioTriple(payload: DenoiseAudioPayload): boolean {
    return (
        typeof payload.audioBufferId === 'string' &&
        payload.audioBufferId.length > 0 &&
        isOptionalNonEmptyString(payload.originalAudioBufferId) &&
        isOptionalNonEmptyString(payload.denoisedAudioBufferId) &&
        isOptionalNonEmptyString(payload.expectedAudioBufferId) &&
        isOptionalNonEmptyString(payload.expectedOriginalAudioBufferId) &&
        isOptionalNonEmptyString(payload.expectedDenoisedAudioBufferId)
    );
}

function matchesTarget(left: DenoiseAudioPayload, right: DenoiseAudioPayload): boolean {
    return (
        left.audioBufferId === right.audioBufferId &&
        left.originalAudioBufferId === right.originalAudioBufferId &&
        left.denoisedAudioBufferId === right.denoisedAudioBufferId
    );
}

function expectsTarget(guarded: DenoiseAudioPayload, target: DenoiseAudioPayload): boolean {
    return (
        guarded.expectedAudioBufferId === target.audioBufferId &&
        guarded.expectedOriginalAudioBufferId === target.originalAudioBufferId &&
        guarded.expectedDenoisedAudioBufferId === target.denoisedAudioBufferId
    );
}

function hasValidReplayTriple(
    action: DenoiseAudioPayload,
    inverse: DenoiseAudioPayload,
    redo: DenoiseAudioPayload
): boolean {
    return (
        action.clipId.length > 0 &&
        inverse.clipId === action.clipId &&
        redo.clipId === action.clipId &&
        isValidAudioTriple(action) &&
        isValidAudioTriple(inverse) &&
        isValidAudioTriple(redo) &&
        inverse.expectedAudioBufferId !== undefined &&
        redo.expectedAudioBufferId !== undefined
    );
}

function actionHasExpectedGuard(payload: DenoiseAudioPayload): boolean {
    return (
        payload.expectedAudioBufferId !== undefined ||
        payload.expectedOriginalAudioBufferId !== undefined ||
        payload.expectedDenoisedAudioBufferId !== undefined
    );
}

/**
 * A saved denoise or A/B switch is replayable only when its undo and redo are paired
 * `setClipDenoiseAudio` actions for the same clip whose `expected*` guards mirror each
 * other's target state.
 */
export function isSetClipDenoiseAudioSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'setClipDenoiseAudio') {
        return false;
    }
    if (entry.inverseAction === null) {
        return entry.redoAction === undefined;
    }
    if (entry.inverseAction.type !== 'setClipDenoiseAudio' || entry.redoAction?.type !== 'setClipDenoiseAudio') {
        return false;
    }
    const action = entry.action.payload;
    const inverse = entry.inverseAction.payload;
    const redo = entry.redoAction.payload;
    return (
        hasValidReplayTriple(action, inverse, redo) &&
        (!actionHasExpectedGuard(action) || expectsTarget(action, inverse)) &&
        matchesTarget(redo, action) &&
        expectsTarget(inverse, redo) &&
        expectsTarget(redo, inverse)
    );
}
