import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';
import { validateMidiOutputRoute } from '#/utils/midiOutputRouting';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { updateTrack } from '../../useCases/updateTrack';

import { readPlannedDisplayTrack } from './readPlannedDisplayTrack';

function isVcaMidiRoute(
    track: { readonly kind: string } | null | undefined,
    destination: { readonly kind: string } | null | undefined
): boolean {
    return track?.kind === 'vca' || destination?.kind === 'vca';
}

function isTrackCreationOrRestoreFor(prior: AppAction, trackId: string): boolean {
    if (prior.type === 'addTrack') {
        return prior.payload.id === trackId;
    }
    if (prior.type === 'createBus') {
        return prior.payload.busId === trackId;
    }
    if (prior.type === 'createFolder') {
        return prior.payload.folderTrackId === trackId;
    }
    if (prior.type === 'duplicateTrack') {
        return prior.payload.targetTrackId === trackId;
    }
    if (prior.type === 'restoreTrack') {
        return prior.payload.trackId === trackId;
    }
    if (prior.type === 'restoreTracks') {
        return prior.payload.restores.some((entry) => entry.trackId === trackId);
    }
    return false;
}

function isTrackRemovalFor(prior: AppAction, trackId: string): boolean {
    if (prior.type === 'removeTrack' || prior.type === 'discardCreatedTrack') {
        return prior.payload.trackId === trackId;
    }
    if (prior.type === 'removeAllTracks') {
        return true;
    }
    if (prior.type === 'discardCreatedTracks') {
        return prior.payload.trackIds.includes(trackId);
    }
    if (prior.type === 'discardImportedStemSet') {
        return prior.payload.folderId === trackId || prior.payload.stemTrackIds.includes(trackId);
    }
    if (prior.type === 'restoreTrackGroupMemberships') {
        return prior.payload.removeFolderId === trackId || prior.payload.restoreFolder?.id === trackId;
    }
    return false;
}

function findLastLifecycleIndex(actions: readonly AppAction[], actionIndex: number, trackId: string): number {
    for (let index = actionIndex - 1; index >= 0; index -= 1) {
        const prior = actions[index];
        if (prior && (isTrackCreationOrRestoreFor(prior, trackId) || isTrackRemovalFor(prior, trackId))) {
            return index;
        }
    }
    return -1;
}

/**
 * Inverse of `setMidiOutput` and `clearMidiOutput`, guarded against a newer routing
 * change. Only ever dispatched as an inverse or redo action (with `skipUndo`) from the
 * undo engine, so it is not itself undoable.
 */
export const handleRestoreMidiOutput = createHandler<'restoreMidiOutput'>({
    canReportConflict: true,
    canReapplyAfterDivergence: () => true,
    validate: (action, context) => {
        const track = readPlannedDisplayTrack(action.payload.trackId, context);
        let destination;
        if (action.payload.replacement !== null) {
            destination = readPlannedDisplayTrack(action.payload.replacement, context);
        }
        if (track === null || isVcaMidiRoute(track, destination)) {
            return false;
        }
        const lastLifecycleIndex = findLastLifecycleIndex(context.actions, context.actionIndex, action.payload.trackId);
        let plannedMidiOutputTrackId = track.midiOutputTrackId;
        for (const prior of context.actions.slice(lastLifecycleIndex + 1, context.actionIndex)) {
            if (prior.type === 'setMidiOutput' && prior.payload.trackId === action.payload.trackId) {
                plannedMidiOutputTrackId = prior.payload.destinationTrackId;
            } else if (prior.type === 'clearMidiOutput' && prior.payload.trackId === action.payload.trackId) {
                plannedMidiOutputTrackId = null;
            } else if (prior.type === 'restoreMidiOutput' && prior.payload.trackId === action.payload.trackId) {
                plannedMidiOutputTrackId = prior.payload.replacement;
            }
        }
        return plannedMidiOutputTrackId === action.payload.expected;
    },
    execute: (action) => {
        const tracks = getTrackStoreState()?.tracks ?? [];
        const track = tracks.find((candidate) => candidate.id === action.payload.trackId);
        let destination;
        if (action.payload.replacement !== null) {
            destination = tracks.find((candidate) => candidate.id === action.payload.replacement);
        }
        if (!track || isVcaMidiRoute(track, destination) || track.midiOutputTrackId !== action.payload.expected) {
            return { status: 'conflict' };
        }
        if (track.midiOutputTrackId === action.payload.replacement) {
            return { status: 'no-write' };
        }
        if (action.payload.replacement !== null) {
            const validation = validateMidiOutputRoute({
                sourceTrackId: track.id,
                destinationTrackId: action.payload.replacement,
                tracks,
            });
            if (!validation.ok) {
                return { status: 'conflict', reason: validation.reason };
            }
        }
        updateTrack(track.id, (candidate) => ({ ...candidate, midiOutputTrackId: action.payload.replacement }));
        return { status: 'written' };
    },
    describe: () => ({ label: 'Restore MIDI output routing', inverseAction: null }),
    isNoop: (action) => {
        const tracks = getTrackStoreState()?.tracks ?? [];
        const track = tracks.find((candidate) => candidate.id === action.payload.trackId);
        let destination;
        if (action.payload.replacement !== null) {
            destination = tracks.find((candidate) => candidate.id === action.payload.replacement);
        }
        if (!track || isVcaMidiRoute(track, destination)) {
            return false;
        }
        return (
            track.midiOutputTrackId === action.payload.expected &&
            track.midiOutputTrackId === action.payload.replacement
        );
    },
    undoable: false,
});
