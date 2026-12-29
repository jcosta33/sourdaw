import { resolveSendLevelFields, SEND_LEVEL_LAW } from '#/utils/audioLevelLaw';
import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

type AddSendPayload = Extract<AppAction, { type: 'addSend' }>['payload'];
type RemoveSendPayload = Extract<AppAction, { type: 'removeSend' }>['payload'];
type SendTarget = { readonly trackId: string; readonly busId: string };

function matchesAddSendTarget(forward: SendTarget, inverse: SendTarget, redo: SendTarget): boolean {
    return (
        inverse.trackId === forward.trackId &&
        redo.trackId === forward.trackId &&
        inverse.busId === forward.busId &&
        redo.busId === forward.busId
    );
}

function hasCompleteAddSendLegs(inverse: RemoveSendPayload, redo: AddSendPayload): boolean {
    return (
        inverse.expectedLevel !== undefined &&
        inverse.expectedPreFader !== undefined &&
        redo.level !== undefined &&
        redo.preFader !== undefined &&
        redo.expectedAbsent === true
    );
}

function matchesAddSendValues(forward: AddSendPayload, inverse: RemoveSendPayload, redo: AddSendPayload): boolean {
    const requested = resolveSendLevelFields(forward, SEND_LEVEL_LAW.unity);
    if (!requested.ok) {
        return false;
    }
    const preFader = forward.preFader ?? false;
    return (
        Object.is(inverse.expectedLevel, requested.linear) &&
        Object.is(redo.level, requested.linear) &&
        inverse.expectedPreFader === preFader &&
        redo.preFader === preFader
    );
}

function matchesAddSendLegs(forward: AddSendPayload, inverse: RemoveSendPayload, redo: AddSendPayload): boolean {
    if (!matchesAddSendTarget(forward, inverse, redo)) {
        return false;
    }
    if (!hasCompleteAddSendLegs(inverse, redo)) {
        return false;
    }
    return matchesAddSendValues(forward, inverse, redo);
}

/**
 * An `addSend` reverses through `removeSend` and replays through a linear `addSend`. Both legs are
 * guarded by the resolved linear level and default tap point regardless of forward guard fields.
 */
export function isAddSendSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'addSend') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'removeSend' || redoAction?.type !== 'addSend') {
        return false;
    }
    return matchesAddSendLegs(action.payload, inverseAction.payload, redoAction.payload);
}
