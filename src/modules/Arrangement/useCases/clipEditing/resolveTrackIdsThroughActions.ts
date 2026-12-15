import { type AppAction } from '#/utils/handlerContract';

function insertTrackIdAt(trackIds: readonly string[], trackId: string, index?: number): readonly string[] {
    if (trackIds.includes(trackId)) {
        return trackIds;
    }
    const next = [...trackIds];
    if (typeof index !== 'number') {
        next.push(trackId);
        return next;
    }
    const clampedIndex = Math.max(0, Math.min(index, next.length));
    next.splice(clampedIndex, 0, trackId);
    return next;
}

function applyTrackIdChange(trackIds: readonly string[], action: AppAction): readonly string[] {
    if (action.type === 'removeTrack' || action.type === 'discardCreatedTrack') {
        return trackIds.filter((id) => id !== action.payload.trackId);
    }
    if (action.type === 'removeAllTracks') {
        return [];
    }
    if (action.type === 'addTrack') {
        return insertTrackIdAt(trackIds, action.payload.id);
    }
    if (action.type === 'createBus') {
        return insertTrackIdAt(trackIds, action.payload.busId);
    }
    if (action.type === 'createFolder') {
        return insertTrackIdAt(trackIds, action.payload.folderTrackId);
    }
    if (action.type === 'duplicateTrack') {
        return insertTrackIdAt(trackIds, action.payload.targetTrackId);
    }
    if (action.type === 'restoreTrack') {
        return insertTrackIdAt(trackIds, action.payload.trackId, action.payload.trackIndex);
    }
    return trackIds;
}

export function resolveTrackIdsThroughActions(
    initialTracks: readonly { readonly id: string }[],
    actions: readonly AppAction[]
): readonly string[] {
    let trackIds: readonly string[] = initialTracks.map((track) => track.id);
    for (const action of actions) {
        trackIds = applyTrackIdChange(trackIds, action);
    }
    return trackIds;
}
