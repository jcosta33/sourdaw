import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

type SetClipGainEnvelopeAction = Extract<AppAction, { type: 'setClipGainEnvelope' }>;
type AddGainEnvelopePointAction = Extract<AppAction, { type: 'addGainEnvelopePoint' }>;
type ClipGainEnvelopeSnapshot = NonNullable<SetClipGainEnvelopeAction['payload']['envelope']>;
type ClipGainEnvelopePointSnapshot = ClipGainEnvelopeSnapshot['points'][number];

function isEnvelopeForClip(clipId: string, envelope: { readonly clipId: string } | null | undefined): boolean {
    return envelope === null || envelope === undefined || envelope.clipId === clipId;
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isGainEnvelopePointSnapshot(value: unknown): value is ClipGainEnvelopePointSnapshot {
    return (
        isRecord(value) &&
        typeof value.id === 'string' &&
        value.id.length > 0 &&
        isFiniteNumber(value.beatOffset) &&
        isFiniteNumber(value.gainDb)
    );
}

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
    if (
        !isEnvelopeForClip(clipId, inverse.envelope) ||
        !isEnvelopeForClip(clipId, inverse.expectedEnvelope) ||
        !isEnvelopeForClip(clipId, redo.envelope) ||
        !isEnvelopeForClip(clipId, redo.expectedEnvelope)
    ) {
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
        isEnvelopeForClip(action.payload.clipId, action.payload.envelope) &&
        isEnvelopeForClip(action.payload.clipId, action.payload.expectedEnvelope) &&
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

function addedPointForAction(action: AddGainEnvelopePointAction, pointId: string): ClipGainEnvelopePointSnapshot {
    return {
        id: pointId,
        beatOffset: Math.max(0, action.payload.beatOffset),
        gainDb: Math.max(-60, Math.min(12, action.payload.gainDb)),
    };
}

function isValidAddPointInverse(
    action: AddGainEnvelopePointAction,
    inverseAction: HandlerSessionActionEntry['inverseAction']
): inverseAction is Extract<AppAction, { type: 'removeGainEnvelopePoint' }> {
    if (inverseAction?.type !== 'removeGainEnvelopePoint') {
        return false;
    }
    const pointId = inverseAction.payload.pointId;
    if (
        typeof pointId !== 'string' ||
        pointId.length === 0 ||
        inverseAction.payload.clipId !== action.payload.clipId ||
        (action.payload.pointId !== undefined && action.payload.pointId !== pointId) ||
        !Number.isFinite(action.payload.beatOffset) ||
        !Number.isFinite(action.payload.gainDb)
    ) {
        return false;
    }
    return valuesEqual(inverseAction.payload.expectedPoint, addedPointForAction(action, pointId));
}

function insertAddedPoint(
    points: readonly ClipGainEnvelopePointSnapshot[],
    addedPoint: ClipGainEnvelopePointSnapshot,
    rawBeatOffset: number
): readonly ClipGainEnvelopePointSnapshot[] {
    const index = points.findIndex((point) => point.beatOffset > rawBeatOffset);
    if (index === -1) {
        return [...points, addedPoint];
    }
    return [...points.slice(0, index), addedPoint, ...points.slice(index)];
}

/** The post-add envelope the handler's redo writes, derived by its insertion law. */
function derivePostAddEnvelope(
    expectedEnvelope: unknown,
    addedPoint: ClipGainEnvelopePointSnapshot,
    rawBeatOffset: number
): Record<string, unknown> | null {
    if (!isRecord(expectedEnvelope)) {
        return null;
    }
    const points = expectedEnvelope.points;
    if (
        typeof expectedEnvelope.clipId !== 'string' ||
        typeof expectedEnvelope.enabled !== 'boolean' ||
        !Array.isArray(points) ||
        !points.every(isGainEnvelopePointSnapshot)
    ) {
        return null;
    }
    if (points.length === 0 || points.some((point) => point.id === addedPoint.id)) {
        return null;
    }
    return { ...expectedEnvelope, points: insertAddedPoint(points, addedPoint, rawBeatOffset) };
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
    if (
        redo.clipId !== action.payload.clipId ||
        redo.expectedEnvelope === undefined ||
        redo.expectedEnvelope === null ||
        redo.envelope === null ||
        redo.envelope === undefined ||
        !isEnvelopeForClip(action.payload.clipId, redo.expectedEnvelope) ||
        !isEnvelopeForClip(action.payload.clipId, redo.envelope)
    ) {
        return false;
    }
    const addedPoint = addedPointForAction(action, pointId);
    const derivedEnvelope = derivePostAddEnvelope(redo.expectedEnvelope, addedPoint, action.payload.beatOffset);
    if (derivedEnvelope === null) {
        return false;
    }
    return valuesEqual(redo.envelope, derivedEnvelope);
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
