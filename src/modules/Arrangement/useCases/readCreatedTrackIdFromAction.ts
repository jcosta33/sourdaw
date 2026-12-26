import { type AppAction } from '#/utils/handlerContract';

/** Returns the track id created or restored by an action when it introduces a track to the batch. */
export function readCreatedTrackIdFromAction(action: AppAction): string | undefined {
    if (action.type === 'addTrack') {
        return action.payload.id;
    }
    if (action.type === 'createBus') {
        return action.payload.busId;
    }
    if (action.type === 'createFolder') {
        return action.payload.folderTrackId;
    }
    if (action.type === 'duplicateTrack') {
        return action.payload.targetTrackId;
    }
    if (action.type === 'restoreTrack') {
        return action.payload.trackId;
    }
    return undefined;
}
