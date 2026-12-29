import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

type CreateAltPayload = Extract<AppAction, { type: 'createTrackAlternative' }>['payload'];
type DeleteAltPayload = Extract<AppAction, { type: 'deleteTrackAlternative' }>['payload'];
type RenameAltPayload = Extract<AppAction, { type: 'renameTrackAlternative' }>['payload'];
type SwitchAltPayload = Extract<AppAction, { type: 'switchTrackAlternative' }>['payload'];

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function areCreateAltIdsValid(forward: CreateAltPayload, inverse: DeleteAltPayload, redo: CreateAltPayload): boolean {
    if (inverse.trackId !== forward.trackId || redo.trackId !== forward.trackId) {
        return false;
    }
    if (!isNonEmptyString(redo.alternativeId) || inverse.alternativeId !== redo.alternativeId) {
        return false;
    }
    return forward.alternativeId === undefined || forward.alternativeId === redo.alternativeId;
}

function areCreateAltGuardsValid(
    inverse: DeleteAltPayload,
    redo: CreateAltPayload,
    forward: CreateAltPayload
): boolean {
    if (
        inverse.expectedActiveAlternativeId !== redo.alternativeId ||
        !isNonEmptyString(inverse.fallbackAlternativeId)
    ) {
        return false;
    }
    if (redo.expectedActiveAlternativeId !== inverse.fallbackAlternativeId) {
        return false;
    }
    return redo.name === forward.name && redo.duplicateActive === forward.duplicateActive;
}

function areRenameAltLegsValid(forward: RenameAltPayload, inverse: RenameAltPayload, redo: RenameAltPayload): boolean {
    if (inverse.trackId !== forward.trackId || redo.trackId !== forward.trackId) {
        return false;
    }
    if (inverse.alternativeId !== forward.alternativeId || redo.alternativeId !== forward.alternativeId) {
        return false;
    }
    if (inverse.expectedName !== forward.name || redo.name !== forward.name || redo.expectedName === undefined) {
        return false;
    }
    return inverse.name === redo.expectedName;
}

function areSwitchAltLegsValid(forward: SwitchAltPayload, inverse: SwitchAltPayload, redo: SwitchAltPayload): boolean {
    if (inverse.trackId !== forward.trackId || redo.trackId !== forward.trackId) {
        return false;
    }
    if (!isNonEmptyString(forward.alternativeId) || !isNonEmptyString(inverse.alternativeId)) {
        return false;
    }
    if (inverse.expectedActiveAlternativeId !== forward.alternativeId || redo.alternativeId !== forward.alternativeId) {
        return false;
    }
    return redo.expectedActiveAlternativeId === inverse.alternativeId;
}

export function isCreateTrackAlternativeSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'createTrackAlternative') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'deleteTrackAlternative' || redoAction?.type !== 'createTrackAlternative') {
        return false;
    }
    return (
        areCreateAltIdsValid(action.payload, inverseAction.payload, redoAction.payload) &&
        areCreateAltGuardsValid(inverseAction.payload, redoAction.payload, action.payload)
    );
}

export function isRenameTrackAlternativeSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'renameTrackAlternative') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'renameTrackAlternative' || redoAction?.type !== 'renameTrackAlternative') {
        return false;
    }
    return areRenameAltLegsValid(action.payload, inverseAction.payload, redoAction.payload);
}

export function isSwitchTrackAlternativeSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'switchTrackAlternative') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'switchTrackAlternative' || redoAction?.type !== 'switchTrackAlternative') {
        return false;
    }
    return areSwitchAltLegsValid(action.payload, inverseAction.payload, redoAction.payload);
}
