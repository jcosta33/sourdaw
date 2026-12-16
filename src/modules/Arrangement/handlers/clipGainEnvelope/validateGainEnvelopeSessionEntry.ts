import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

type SetClipGainEnvelopeAction = Extract<AppAction, { type: 'setClipGainEnvelope' }>;
type AddGainEnvelopePointAction = Extract<AppAction, { type: 'addGainEnvelopePoint' }>;

function isGuardedSetClipGainEnvelopeReplayPair(
    clipId: string,
    inverseAction: SetClipGainEnvelopeAction,
    redoAction: SetClipGainEnvelopeAction
): boolean {
    const inverse = inverseAction.payload;
    const redo = redoAction.payload;
    if (inverse.clipId !== clipId || redo.clipId !== clipId) {
        return false;
    }
    if (inverse.expectedEnvelope === undefined || redo.expectedEnvelope === undefined) {
        return false;
    }
    return valuesEqual(inverse.envelope, redo.expectedEnvelope) && valuesEqual(redo.envelope, inverse.expectedEnvelope);
}

export function isSetClipGainEnvelopeSessionEntry({
    action,
    inverseAction,
    redoAction,
}: HandlerSessionActionEntry): boolean {
    if (
        action.type !== 'setClipGainEnvelope' ||
        inverseAction?.type !== 'setClipGainEnvelope' ||
        redoAction?.type !== 'setClipGainEnvelope'
    ) {
        return false;
    }
    return (
        isGuardedSetClipGainEnvelopeReplayPair(action.payload.clipId, inverseAction, redoAction) &&
        valuesEqual(redoAction.payload.envelope, action.payload.envelope)
    );
}

export function isRemoveGainEnvelopePointSessionEntry({
    action,
    inverseAction,
    redoAction,
}: HandlerSessionActionEntry): boolean {
    if (
        action.type !== 'removeGainEnvelopePoint' ||
        inverseAction?.type !== 'setClipGainEnvelope' ||
        redoAction?.type !== 'setClipGainEnvelope'
    ) {
        return false;
    }
    return (
        isGuardedSetClipGainEnvelopeReplayPair(action.payload.clipId, inverseAction, redoAction) &&
        inverseAction.payload.envelope !== null &&
        redoAction.payload.envelope !== null
    );
}

export function isResetClipGainEnvelopeSessionEntry({
    action,
    inverseAction,
    redoAction,
}: HandlerSessionActionEntry): boolean {
    if (
        action.type !== 'resetClipGainEnvelope' ||
        inverseAction?.type !== 'setClipGainEnvelope' ||
        redoAction?.type !== 'setClipGainEnvelope'
    ) {
        return false;
    }
    return (
        isGuardedSetClipGainEnvelopeReplayPair(action.payload.clipId, inverseAction, redoAction) &&
        redoAction.payload.envelope !== null
    );
}

function isExistingToggleReplayPair(
    clipId: string,
    inverseAction: HandlerSessionActionEntry['inverseAction'],
    redoAction: HandlerSessionActionEntry['redoAction']
): boolean {
    if (inverseAction?.type !== 'toggleClipGainEnvelope' || redoAction?.type !== 'toggleClipGainEnvelope') {
        return false;
    }
    return (
        inverseAction.payload.clipId === clipId &&
        redoAction.payload.clipId === clipId &&
        typeof inverseAction.payload.expectedEnabled === 'boolean' &&
        typeof redoAction.payload.expectedEnabled === 'boolean' &&
        inverseAction.payload.expectedEnabled === !redoAction.payload.expectedEnabled
    );
}

export function isToggleClipGainEnvelopeSessionEntry({
    action,
    inverseAction,
    redoAction,
}: HandlerSessionActionEntry): boolean {
    if (action.type !== 'toggleClipGainEnvelope') {
        return false;
    }
    const clipId = action.payload.clipId;
    if (inverseAction?.type === 'setClipGainEnvelope' && redoAction?.type === 'setClipGainEnvelope') {
        return (
            isGuardedSetClipGainEnvelopeReplayPair(clipId, inverseAction, redoAction) &&
            inverseAction.payload.envelope === null &&
            redoAction.payload.envelope !== null
        );
    }
    return isExistingToggleReplayPair(clipId, inverseAction, redoAction);
}

function isValidAddPointInverse(
    action: AddGainEnvelopePointAction,
    inverseAction: HandlerSessionActionEntry['inverseAction']
): inverseAction is Extract<AppAction, { type: 'removeGainEnvelopePoint' }> {
    if (inverseAction?.type !== 'removeGainEnvelopePoint') {
        return false;
    }
    const pointId = inverseAction.payload.pointId;
    return (
        inverseAction.payload.clipId === action.payload.clipId &&
        pointId.length > 0 &&
        (action.payload.pointId === undefined || action.payload.pointId === pointId) &&
        inverseAction.payload.expectedPoint?.id === pointId
    );
}

function isNonEmptyAddPointReplayPair(
    action: AddGainEnvelopePointAction,
    inverseAction: HandlerSessionActionEntry['inverseAction'],
    redoAction: HandlerSessionActionEntry['redoAction']
): boolean {
    if (!isValidAddPointInverse(action, inverseAction) || redoAction?.type !== 'setClipGainEnvelope') {
        return false;
    }
    const pointId = inverseAction.payload.pointId;
    const redo = redoAction.payload;
    return (
        redo.clipId === action.payload.clipId &&
        redo.expectedEnvelope !== undefined &&
        redo.expectedEnvelope !== null &&
        redo.envelope !== null &&
        redo.envelope.points.some((point) => point.id === pointId)
    );
}

export function isAddGainEnvelopePointSessionEntry({
    action,
    inverseAction,
    redoAction,
}: HandlerSessionActionEntry): boolean {
    if (action.type !== 'addGainEnvelopePoint') {
        return false;
    }
    if (inverseAction?.type === 'setClipGainEnvelope' && redoAction?.type === 'setClipGainEnvelope') {
        return (
            isGuardedSetClipGainEnvelopeReplayPair(action.payload.clipId, inverseAction, redoAction) &&
            redoAction.payload.envelope !== null
        );
    }
    return isNonEmptyAddPointReplayPair(action, inverseAction, redoAction);
}
