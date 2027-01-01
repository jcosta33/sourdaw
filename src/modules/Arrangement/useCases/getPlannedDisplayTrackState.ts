import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { getPlannedTrackState } from '../handlers/getPlannedTrackState';
import { type Track } from '../models/Track';

function affectsDisplayTrack(action: AppAction, trackId: string): boolean {
    if (action.type === 'removeAllTracks') {
        return true;
    }
    if (action.type === 'restoreTracks') {
        return action.payload.restores.some(
            (restore) =>
                restore.trackId === trackId ||
                restore.batchRestoreTracks?.some((sibling) => sibling.trackId === trackId) === true
        );
    }
    if (action.type === 'autoOrganizeProject') {
        return (
            action.payload.tracks.some((entry) => entry.trackId === trackId && Boolean(entry.newName)) ||
            action.payload.replacementTracks?.some((entry) => entry.trackId === trackId) === true ||
            action.payload.removeFolderIds?.includes(trackId) === true ||
            action.payload.restoreFolders?.some((entry) => entry.folderId === trackId) === true
        );
    }
    if (
        action.type === 'loadPreset' ||
        action.type === 'loadExternalPlugin' ||
        action.type === 'discardCreatedTrack' ||
        action.type === 'flattenTrack' ||
        action.type === 'bounceInPlace'
    ) {
        return action.payload.trackId === trackId;
    }
    if (action.type === 'discardCreatedTracks') {
        return action.payload.trackIds.includes(trackId);
    }
    if (action.type === 'discardImportedStemSet') {
        return action.payload.folderId === trackId || action.payload.stemTrackIds.includes(trackId);
    }
    return false;
}

export function getPlannedDisplayTrackState(context: HandlerValidationContext, trackId: string): Track | null {
    const prior = context.actions.slice(0, context.actionIndex);
    if (prior.some((action) => affectsDisplayTrack(action, trackId))) {
        return null;
    }
    return getPlannedTrackState(context, trackId);
}
