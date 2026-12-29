import { getCurrentAutomergeStorageMutationOwner } from '#/infra/store/storage/createAutomergeStorage';

type TrackSelectionIntentState = {
    selectedTrackId: string | null;
    ghostClips?: unknown;
};

// Ephemeral intent, separate from both document fields and an owner's optimistic value.
const selectionIntents = new WeakMap<TrackSelectionIntentState, { owner: object | undefined }>();

export function recordTrackSelectionIntent(value: TrackSelectionIntentState): void {
    selectionIntents.set(value, { owner: getCurrentAutomergeStorageMutationOwner() });
}

export function readTrackSelectionIntent(value: TrackSelectionIntentState): { owner: object | undefined } | undefined {
    return selectionIntents.get(value);
}
