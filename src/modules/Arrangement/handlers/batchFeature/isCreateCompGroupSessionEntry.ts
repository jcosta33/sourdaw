import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

type CreateCompGroupPayload = Extract<AppAction, { type: 'createCompGroup' }>['payload'];
type DiscardCompGroupPayload = Extract<AppAction, { type: 'discardCreatedCompGroup' }>['payload'];

function isNullableString(value: unknown): value is string | null {
    return value === null || typeof value === 'string';
}

function areCompGroupLegsValid(
    groupId: string,
    forward: CreateCompGroupPayload,
    inverse: DiscardCompGroupPayload,
    redo: CreateCompGroupPayload
): boolean {
    if (inverse.groupId !== groupId || inverse.expectedActiveGroupId !== groupId || redo.groupId !== groupId) {
        return false;
    }
    if (!isNullableString(inverse.replacementActiveGroupId)) {
        return false;
    }
    if (redo.expectedActiveGroupId !== inverse.replacementActiveGroupId) {
        return false;
    }
    return redo.name === forward.name && valuesEqual(redo.trackIds, forward.trackIds);
}

/**
 * Creation overwrites the active group with the new group's own id, so undo discards that group
 * while expecting it active and restoring the previous active group id (`string | null`).
 */
export function isCreateCompGroupSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'createCompGroup') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'discardCreatedCompGroup' || redoAction?.type !== 'createCompGroup') {
        return false;
    }
    const groupId = action.payload.groupId;
    if (typeof groupId !== 'string' || groupId.length === 0) {
        return false;
    }
    return areCompGroupLegsValid(groupId, action.payload, inverseAction.payload, redoAction.payload);
}
