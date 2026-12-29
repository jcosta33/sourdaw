import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { getPlannedTrackState } from '../handlers/getPlannedTrackState';
import { type Track } from '../models/Track';

function affectsDisplayTrack(action: AppAction, trackId: string): boolean {
    switch (action.type) {
        case 'removeAllTracks':
            return true;
        case 'restoreTracks':
            return action.payload.restores.some(
                (restore) =>
                    restore.trackId === trackId ||
                    restore.batchRestoreTracks?.some((sibling) => sibling.trackId === trackId) === true
            );
        case 'loadPreset':
        case 'loadExternalPlugin':
        case 'discardCreatedTrack':
            return action.payload.trackId === trackId;
        case 'discardCreatedTracks':
            return action.payload.trackIds.includes(trackId);
        case 'discardImportedStemSet':
            return action.payload.folderId === trackId || action.payload.stemTrackIds.includes(trackId);
        default:
            return false;
    }
}

export function getPlannedDisplayTrackState(context: HandlerValidationContext, trackId: string): Track | null {
    const prior = context.actions.slice(0, context.actionIndex);
    const unsupported = prior.some((action) => affectsDisplayTrack(action, trackId));
    if (unsupported) {
        return null;
    }
    return getPlannedTrackState(context, trackId);
}
