import { resolveSendLevelFields } from '#/utils/audioLevelLaw';
import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

type SetSendPayload = Extract<AppAction, { type: 'setSend' }>['payload'];
type SendTarget = { readonly trackId: string; readonly busId: string };

function matchesSetSendTarget(forward: SendTarget, inverse: SendTarget, redo: SendTarget): boolean {
    return (
        inverse.trackId === forward.trackId &&
        redo.trackId === forward.trackId &&
        inverse.busId === forward.busId &&
        redo.busId === forward.busId
    );
}

function hasCompleteSetSendLegs(inverse: SetSendPayload, redo: SetSendPayload): boolean {
    return (
        inverse.level !== undefined &&
        inverse.preFader !== undefined &&
        inverse.expectedLevel !== undefined &&
        inverse.expectedPreFader !== undefined &&
        redo.level !== undefined &&
        redo.preFader !== undefined &&
        redo.expectedLevel !== undefined &&
        redo.expectedPreFader !== undefined
    );
}

function matchesSetSendCrossValues(inverse: SetSendPayload, redo: SetSendPayload): boolean {
    return (
        Object.is(inverse.level, redo.expectedLevel) &&
        inverse.preFader === redo.expectedPreFader &&
        Object.is(inverse.expectedLevel, redo.level) &&
        inverse.expectedPreFader === redo.preFader
    );
}

function matchesSetSendWrittenValues(
    forward: SetSendPayload,
    previousLevel: number,
    inverse: SetSendPayload,
    redo: SetSendPayload
): boolean {
    const requested = resolveSendLevelFields(forward, previousLevel);
    if (!requested.ok) {
        return false;
    }
    return Object.is(inverse.expectedLevel, requested.linear) && Object.is(redo.level, requested.linear);
}

function matchesSetSendLegs(forward: SetSendPayload, inverse: SetSendPayload, redo: SetSendPayload): boolean {
    if (!matchesSetSendTarget(forward, inverse, redo) || !hasCompleteSetSendLegs(inverse, redo)) {
        return false;
    }
    const previousLevel = inverse.level;
    const previousPreFader = inverse.preFader;
    if (previousLevel === undefined || previousPreFader === undefined) {
        return false;
    }
    if (!matchesSetSendCrossValues(inverse, redo) || redo.preFader !== (forward.preFader ?? previousPreFader)) {
        return false;
    }
    return matchesSetSendWrittenValues(forward, previousLevel, inverse, redo);
}

/**
 * Validates both tap-point-only and level-moving `setSend` entries. Forward guards may be absent or
 * partial, but `describe` always writes linear levels and explicit tap points on all four leg fields.
 */
export function isSetSendSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'setSend') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'setSend' || redoAction?.type !== 'setSend') {
        return false;
    }
    return matchesSetSendLegs(action.payload, inverseAction.payload, redoAction.payload);
}
