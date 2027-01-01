import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

type AddSendPayload = Extract<AppAction, { type: 'addSend' }>['payload'];
type RemoveSendPayload = Extract<AppAction, { type: 'removeSend' }>['payload'];
type SendTarget = { readonly trackId: string; readonly busId: string };

function matchesRemoveSendTarget(forward: SendTarget, inverse: SendTarget, redo: SendTarget): boolean {
    return (
        inverse.trackId === forward.trackId &&
        redo.trackId === forward.trackId &&
        inverse.busId === forward.busId &&
        redo.busId === forward.busId
    );
}

function hasCompleteRemoveSendLegs(inverse: AddSendPayload, redo: RemoveSendPayload): boolean {
    return (
        inverse.level !== undefined &&
        inverse.preFader !== undefined &&
        inverse.expectedAbsent === true &&
        inverse.levelDb === undefined &&
        inverse.deltaDb === undefined &&
        redo.expectedLevel !== undefined &&
        redo.expectedPreFader !== undefined
    );
}

function matchesRemoveSendLegs(forward: RemoveSendPayload, inverse: AddSendPayload, redo: RemoveSendPayload): boolean {
    if (!matchesRemoveSendTarget(forward, inverse, redo) || !hasCompleteRemoveSendLegs(inverse, redo)) {
        return false;
    }
    return Object.is(inverse.level, redo.expectedLevel) && inverse.preFader === redo.expectedPreFader;
}

/**
 * `removeSend` always describes a guarded `addSend` recreation and a guarded `removeSend` redo on
 * the same send pair, even when the forward omitted its own expectations.
 */
export function isRemoveSendSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'removeSend') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'addSend' || redoAction?.type !== 'removeSend') {
        return false;
    }
    return matchesRemoveSendLegs(action.payload, inverseAction.payload, redoAction.payload);
}
