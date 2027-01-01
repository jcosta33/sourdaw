import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { validateMidiOutputRoute } from '#/utils/midiOutputRouting';

import { type Track } from '../../stores/trackStore';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { updateTrack } from '../../useCases/updateTrack';

import { readPlannedDisplayTrack, readPlannedDisplayTracks } from './readPlannedDisplayTrack';

type RestoreMidiOutputAction = Extract<AppAction, { type: 'restoreMidiOutput' }>;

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

function findPlannedMidiOutputTrackId(
    action: RestoreMidiOutputAction,
    context: HandlerValidationContext,
    track: Track
): string | null {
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
    return plannedMidiOutputTrackId;
}

function findRouteRefusal(track: Track, replacement: string | null, tracks: readonly Track[]): string | null {
    if (track.kind !== 'midi') {
        return `Track "${track.id}" cannot send MIDI`;
    }
    if (replacement === null) {
        return null;
    }
    const validation = validateMidiOutputRoute({
        sourceTrackId: track.id,
        destinationTrackId: replacement,
        tracks,
    });
    return validation.ok ? null : validation.reason;
}

function findValidationRefusal(action: RestoreMidiOutputAction, context: HandlerValidationContext): string | null {
    const track = readPlannedDisplayTrack(action.payload.trackId, context);
    if (track === null) {
        return `Track "${action.payload.trackId}" was not found`;
    }
    let tracks: Track[] = [track];
    if (track.kind === 'midi' && action.payload.replacement !== null) {
        tracks = readPlannedDisplayTracks(context);
    }
    const routeRefusal = findRouteRefusal(track, action.payload.replacement, tracks);
    if (routeRefusal !== null) {
        return routeRefusal;
    }
    return findPlannedMidiOutputTrackId(action, context, track) === action.payload.expected
        ? null
        : 'MIDI output routing changed after the edit this restores';
}

/**
 * Inverse of `setMidiOutput` and `clearMidiOutput`, guarded against a newer routing
 * change. Only ever dispatched as an inverse or redo action (with `skipUndo`) from the
 * undo engine, so it is not itself undoable.
 */
export const handleRestoreMidiOutput = createHandler<'restoreMidiOutput'>({
    canReportConflict: true,
    canReapplyAfterDivergence: () => true,
    validate: (action, context) => findValidationRefusal(action, context) === null,
    validationRefusalReason: findValidationRefusal,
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
        const routeRefusal = findRouteRefusal(track, action.payload.replacement, tracks);
        if (routeRefusal !== null) {
            return { status: 'conflict', reason: routeRefusal };
        }
        if (track.midiOutputTrackId === action.payload.replacement) {
            return { status: 'no-write' };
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
        if (findRouteRefusal(track, action.payload.replacement, tracks) !== null) {
            return false;
        }
        return (
            track.midiOutputTrackId === action.payload.expected &&
            track.midiOutputTrackId === action.payload.replacement
        );
    },
    undoable: false,
});
