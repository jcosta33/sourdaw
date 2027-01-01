import { readUndoEntryForInverse } from '#/modules/Command/useCases';
import { getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';

type DiscardRecordingAction = Extract<AppAction, { type: 'discardRecording' }>;
type RestoreRecordingAction = Extract<AppAction, { type: 'restoreRecording' }>;

type RecordingOccurrenceTrack = {
    readonly id: unknown;
    readonly clips: readonly unknown[];
};

function originalRecordingOwner(action: DiscardRecordingAction): string | null {
    const entry = readUndoEntryForInverse(action);
    if (entry?.action.type !== 'commitRecording' || entry.redoAction?.type !== 'restoreRecording') {
        return null;
    }
    const original = entry.action.payload.clip;
    const restored = entry.redoAction.payload.clip;
    if (original.id !== action.payload.clipId || restored.id !== original.id || restored.trackId !== original.trackId) {
        return null;
    }
    return original.trackId;
}

function hasExactlyOneOwnedRecordingOccurrence(
    tracks: readonly RecordingOccurrenceTrack[],
    clipId: string,
    owner: string
): boolean {
    let occurrences = 0;
    for (const track of tracks) {
        for (const clip of track.clips) {
            if (!isRecord(clip)) {
                return false;
            }
            if (clip.id !== clipId) {
                continue;
            }
            if (track.id !== owner || clip.trackId !== owner) {
                return false;
            }
            occurrences += 1;
        }
    }
    return occurrences === 1;
}

function rawTracksHaveExactlyOneOwnedRecordingOccurrence(clipId: string, owner: string): boolean {
    const snapshot = getCrdtDoc('root')?.tracks;
    if (!isRecord(snapshot) || !Array.isArray(snapshot.tracks)) {
        return false;
    }
    const tracks: RecordingOccurrenceTrack[] = [];
    for (const track of snapshot.tracks) {
        if (!isRecord(track)) {
            return false;
        }
        if (!Object.hasOwn(track, 'clips')) {
            tracks.push({ id: track.id, clips: [] });
            continue;
        }
        if (!Array.isArray(track.clips)) {
            return false;
        }
        tracks.push({ id: track.id, clips: track.clips });
    }
    return hasExactlyOneOwnedRecordingOccurrence(tracks, clipId, owner);
}

/** The removal use case retires globally, so every occurrence must be authenticated. */
export function recordingDiscardOwnerMatches(
    action: DiscardRecordingAction,
    context?: HandlerValidationContext
): boolean {
    if (context?.executionMode === 'isolated-preview') {
        return false;
    }
    const owner = originalRecordingOwner(action);
    const state = getTrackStoreState();
    if (owner === null || !state) {
        return false;
    }
    if (!hasExactlyOneOwnedRecordingOccurrence(state.tracks, action.payload.clipId, owner)) {
        return false;
    }
    return rawTracksHaveExactlyOneOwnedRecordingOccurrence(action.payload.clipId, owner);
}

/** The typed redo captures its destination; no active owner may be overwritten. */
export function recordingRestoreTargetIsClear(
    action: RestoreRecordingAction,
    context?: HandlerValidationContext
): boolean {
    if (context?.executionMode === 'isolated-preview') {
        return false;
    }
    const state = getTrackStoreState();
    if (!state) {
        return false;
    }
    return (
        state.tracks.some((track) => track.id === action.payload.clip.trackId) &&
        state.tracks.every((track) => track.clips.every((clip) => clip.id !== action.payload.clip.id))
    );
}
