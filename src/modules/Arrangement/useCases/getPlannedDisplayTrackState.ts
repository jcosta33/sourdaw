import { type HandlerValidationContext } from '#/utils/handlerContract';

import { getPlannedTrackState } from '../handlers/getPlannedTrackState';
import { type Track } from '../models/Track';

export function getPlannedDisplayTrackState(context: HandlerValidationContext, trackId: string): Track | null {
    const unsupported = context.actions.slice(0, context.actionIndex).some((action) => {
        if (action.type === 'loadPreset' || action.type === 'loadExternalPlugin') {
            return action.payload.trackId === trackId;
        }
        return (
            action.type === 'removeAllTracks' ||
            action.type === 'discardCreatedTrack' ||
            action.type === 'discardCreatedTracks' ||
            action.type === 'discardImportedStemSet' ||
            action.type === 'restoreTracks'
        );
    });
    if (unsupported) {
        return null;
    }
    return getPlannedTrackState(context, trackId);
}
