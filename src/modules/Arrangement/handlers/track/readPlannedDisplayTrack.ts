import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type Track } from '../../stores/trackStore';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { readCreatedTrackIdFromAction } from '../../useCases/readCreatedTrackIdFromAction';
import { getPlannedTrackState, removesPlannedTrack } from '../getPlannedTrackState';
import { trackCreationByActionType } from '../trackCreationByActionType';

/**
 * The track as the earlier actions of its batch leave it, or as the store holds it outside a
 * batch. A batch describes every action before executing any, so an action reading the live store
 * would capture a pre-batch value an earlier action of the same batch has already moved.
 */
export function readPlannedDisplayTrack(trackId: string, context?: HandlerValidationContext): Track | null {
    if (context) {
        return getPlannedTrackState(context, trackId);
    }
    return getTrackStoreState()?.tracks.find((track) => track.id === trackId) ?? null;
}

function describeUnplannableCreation(actionType: string): string {
    return `${actionType} creates a track whose id is not known before it runs, so the batch's track list cannot be planned`;
}

function readTrackIdAfter(
    trackIds: readonly string[],
    action: AppAction,
    prefix: HandlerValidationContext
): readonly string[] {
    const remaining = trackIds.filter((id) => {
        const track = action.type === 'removeAllTracks' ? getPlannedTrackState(prefix, id) : null;
        return !removesPlannedTrack(action, id, track);
    });
    if (action.type === 'restoreTracks') {
        const restoredIds = action.payload.restores.map((restore) => restore.trackId);
        return [...new Set([...remaining, ...restoredIds])];
    }
    const creation = trackCreationByActionType[action.type];
    if (creation === 'none') {
        return remaining;
    }
    const createdId = creation === 'planned' ? (readCreatedTrackIdFromAction(action) ?? null) : null;
    if (createdId === null) {
        throw new Error(describeUnplannableCreation(action.type));
    }
    return remaining.includes(createdId) ? remaining : [...remaining, createdId];
}

/**
 * Every track as the earlier actions of the batch leave it: the live tracks, those an earlier action
 * creates or restores after them, and none an earlier action removes. A batch holding a creator whose
 * track the planner cannot know is refused, since a list missing that track would be wrong.
 */
export function readPlannedDisplayTracks(context?: HandlerValidationContext): Track[] {
    const live = getTrackStoreState()?.tracks ?? [];
    if (!context) {
        return live;
    }
    const trackIds = context.actions.slice(0, context.actionIndex).reduce<readonly string[]>(
        (ids, action, actionIndex) => readTrackIdAfter(ids, action, { ...context, actionIndex }),
        live.map((track) => track.id)
    );
    return trackIds.map((id) => {
        const planned = getPlannedTrackState(context, id);
        if (planned === null) {
            throw new Error(
                `Track "${id}" an earlier action creates cannot be planned, so the batch's track list is unknown`
            );
        }
        return planned;
    });
}

export function describeMissingTrack(trackId: string): string {
    return `Track "${trackId}" does not exist`;
}
