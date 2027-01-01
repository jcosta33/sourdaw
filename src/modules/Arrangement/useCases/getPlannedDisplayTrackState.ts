import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { getPlannedTrackState } from '../handlers/getPlannedTrackState';
import { type Track } from '../models/Track';

const WHOLE_PROJECT_DISPLAY_ACTIONS: ReadonlySet<AppAction['type']> = new Set([
    'removeAllTracks',
    'consolidateAllTracks',
]);

function affectsAutoOrganizeDisplayTrack(
    payload: Extract<AppAction, { type: 'autoOrganizeProject' }>['payload'],
    trackId: string
): boolean {
    if (payload.tracks.some((entry) => entry.trackId === trackId && Boolean(entry.newName))) {
        return true;
    }
    const replacementChangesName =
        payload.replacementTracks?.some((entry) => {
            if (entry.trackId !== trackId) {
                return false;
            }
            const expected = payload.expectedTracks?.find((candidate) => candidate.trackId === trackId);
            return !expected || expected.name !== entry.name;
        }) === true;
    if (replacementChangesName) {
        return true;
    }
    return (
        payload.removeFolderIds?.includes(trackId) === true ||
        payload.restoreFolders?.some((entry) => entry.folderId === trackId) === true
    );
}

function matchesSingleTrackDisplayAction(action: AppAction, trackId: string): boolean {
    if (
        action.type === 'loadPreset' ||
        action.type === 'loadExternalPlugin' ||
        action.type === 'discardCreatedTrack' ||
        action.type === 'flattenTrack' ||
        action.type === 'bounceInPlace'
    ) {
        return action.payload.trackId === trackId;
    }
    return false;
}

function affectsTrackCollectionRestore(action: AppAction, trackId: string): boolean {
    if (action.type === 'restoreTracks') {
        return action.payload.restores.some(
            (restore) =>
                restore.trackId === trackId ||
                restore.batchRestoreTracks?.some((sibling) => sibling.trackId === trackId) === true
        );
    }
    if (action.type === 'restoreTrackClipStates') {
        return action.payload.replacement.some((entry) => entry.trackId === trackId);
    }
    if (action.type === 'restoreTrackGroupMemberships') {
        return action.payload.removeFolderId === trackId || action.payload.restoreFolder?.id === trackId;
    }
    return false;
}

function affectsDisplayTrack(action: AppAction, trackId: string): boolean {
    if (WHOLE_PROJECT_DISPLAY_ACTIONS.has(action.type)) {
        return true;
    }
    if (action.type === 'autoOrganizeProject') {
        return affectsAutoOrganizeDisplayTrack(action.payload, trackId);
    }
    if (matchesSingleTrackDisplayAction(action, trackId)) {
        return true;
    }
    if (affectsTrackCollectionRestore(action, trackId)) {
        return true;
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
