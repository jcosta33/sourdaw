import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { hasRepeatedEntityId, projectUsesEntityId } from '../models/ProjectEntityIds';
import { trackEntityIds, trackUsesEntityId } from '../models/TrackUsesEntityId';
import { decodeTrackSnapshot } from '../stores/trackStore';
import { getTrackStoreState } from '../useCases/getTrackStoreState';

import { getPlannedTrackState } from './getPlannedTrackState';

type IntroducedIdOwnership = Map<string, string | null>;

type BatchEntityIdState = {
    readonly introducedIds: IntroducedIdOwnership;
    readonly candidateTrackIds: Set<string>;
    readonly alternativeClips: Map<string, Set<string>>;
};

function createBatchEntityIdState(): BatchEntityIdState {
    return { introducedIds: new Map(), candidateTrackIds: new Set(), alternativeClips: new Map() };
}

function addIntroducedId(state: BatchEntityIdState, id: string | undefined, ownerTrackId: string | null = null): void {
    if (id !== undefined && id.length > 0) {
        state.introducedIds.set(id, ownerTrackId);
    }
}

function addOwnedIds(
    state: BatchEntityIdState,
    ownerTrackId: string | null,
    ids: readonly (string | undefined)[]
): void {
    for (const id of ids) {
        addIntroducedId(state, id, ownerTrackId);
    }
}

function rememberAlternativeClips(state: BatchEntityIdState, alternativeId: string, clipIds: readonly string[]): void {
    const remembered = state.alternativeClips.get(alternativeId) ?? new Set<string>();
    for (const clipId of clipIds) {
        remembered.add(clipId);
    }
    state.alternativeClips.set(alternativeId, remembered);
}

function removeOwnedTrackIds(state: BatchEntityIdState, trackId: string): void {
    for (const [id, owner] of state.introducedIds) {
        if (owner === trackId) {
            state.introducedIds.delete(id);
            state.alternativeClips.delete(id);
        }
    }
}

function addCreatedTrack(
    state: BatchEntityIdState,
    trackId: string | undefined,
    ids: readonly (string | undefined)[]
): void {
    if (trackId === undefined) {
        addOwnedIds(state, null, ids);
        return;
    }
    state.candidateTrackIds.add(trackId);
    addOwnedIds(state, trackId, [trackId, ...ids]);
}

function addRestoredTrack(state: BatchEntityIdState, trackId: string, trackSnapshot: unknown): void {
    state.candidateTrackIds.add(trackId);
    const decoded = decodeTrackSnapshot(trackSnapshot);
    if (decoded === null) {
        addIntroducedId(state, trackId, trackId);
        return;
    }
    addOwnedIds(state, trackId, trackEntityIds(decoded));
    for (const alternative of decoded.alternatives) {
        rememberAlternativeClips(
            state,
            alternative.id,
            alternative.clips.map((clip) => clip.id)
        );
    }
}

function collectClipCreateIntroductions(action: AppAction, state: BatchEntityIdState): boolean {
    if (action.type === 'addClip' || action.type === 'drawClip') {
        addIntroducedId(state, action.payload.id, action.payload.trackId);
        return true;
    }
    if (action.type === 'duplicateClip' || action.type === 'duplicateClipToNextBar') {
        addIntroducedId(state, action.payload.targetClipId);
        return true;
    }
    if (action.type === 'duplicateClipAt') {
        addIntroducedId(state, action.payload.targetClipId, action.payload.destinationTrackId);
        return true;
    }
    if (action.type === 'splitClip') {
        addIntroducedId(state, action.payload.rightClipId);
        return true;
    }
    if (action.type === 'glueClips') {
        addIntroducedId(state, action.payload.targetClipId);
        return true;
    }
    return false;
}

function collectClipRestoreIntroductions(action: AppAction, state: BatchEntityIdState): boolean {
    if (action.type === 'restoreClip' || action.type === 'restoreDrawnClip') {
        addIntroducedId(state, action.payload.clipId, action.payload.trackId);
        return true;
    }
    if (action.type === 'restoreClipSplitState') {
        addIntroducedId(state, action.payload.clipId);
        addIntroducedId(state, action.payload.rightClipId);
        return true;
    }
    if (action.type === 'restoreClipGlueState') {
        addOwnedIds(
            state,
            action.payload.replacement.trackId,
            action.payload.replacement.clips.map((clip) => clip.id)
        );
        return true;
    }
    return false;
}

function addTrackClipStateReplacement(
    state: BatchEntityIdState,
    action: Extract<AppAction, { type: 'restoreTrackClipStates' }>
): void {
    for (const entry of action.payload.replacement) {
        addOwnedIds(state, entry.trackId, [
            ...entry.clips.map((clip) => clip.id),
            ...entry.trackFields.devices.map((device) => device.id),
        ]);
        for (const alternative of entry.trackFields.alternatives) {
            const clipIds = alternative.clips.map((clip) => clip.id);
            addOwnedIds(state, entry.trackId, [alternative.id, ...clipIds]);
            rememberAlternativeClips(state, alternative.id, clipIds);
        }
    }
}

type AlternativeSnapshotWithClips = {
    readonly id: string;
    readonly clips: readonly { readonly id: string }[];
};

function hasAlternativeSnapshotClips(alternative: {
    readonly id: string;
}): alternative is AlternativeSnapshotWithClips {
    return 'clips' in alternative && Array.isArray(alternative.clips);
}

function collectAlternativeIntroductions(action: AppAction, state: BatchEntityIdState): boolean {
    if (action.type === 'restoreTrackClipStates') {
        addTrackClipStateReplacement(state, action);
        return true;
    }
    if (action.type === 'restoreTrackAlternativeState') {
        const { trackId, replacement } = action.payload;
        for (const alternative of replacement.alternatives) {
            if (alternative.id === replacement.activeAlternativeId || !hasAlternativeSnapshotClips(alternative)) {
                addOwnedIds(state, trackId, [alternative.id]);
                continue;
            }
            const clipIds = alternative.clips.map((clip) => clip.id);
            addOwnedIds(state, trackId, [alternative.id, ...clipIds]);
            rememberAlternativeClips(state, alternative.id, clipIds);
        }
        const activeClipIds = replacement.clips.map((clip) => clip.id);
        addOwnedIds(state, trackId, activeClipIds);
        if (typeof replacement.activeAlternativeId === 'string') {
            rememberAlternativeClips(state, replacement.activeAlternativeId, activeClipIds);
        }
        return true;
    }
    if (action.type === 'createTrackAlternative') {
        addIntroducedId(state, action.payload.alternativeId, action.payload.trackId);
        return true;
    }
    return false;
}

function collectDeviceIntroductions(action: AppAction, state: BatchEntityIdState): boolean {
    if (action.type === 'addDevice') {
        addIntroducedId(state, action.payload.deviceId, action.payload.trackId);
        return true;
    }
    if (action.type === 'restoreDevice') {
        addOwnedIds(state, action.payload.trackId, [
            action.payload.deviceSnapshot.id,
            ...(action.payload.batchRestoreDevices ?? []).map((restore) => restore.deviceId),
        ]);
        return true;
    }
    return false;
}

function collectTrackCreateIntroductions(action: AppAction, state: BatchEntityIdState): boolean {
    if (action.type === 'addTrack') {
        addCreatedTrack(state, action.payload.id, [
            action.payload.initialAlternativeId,
            action.payload.initialDeviceId,
        ]);
        return true;
    }
    if (action.type === 'createBus') {
        addCreatedTrack(state, action.payload.busId, [action.payload.initialAlternativeId]);
        return true;
    }
    if (action.type === 'createFolder') {
        addCreatedTrack(state, action.payload.folderTrackId, [action.payload.initialAlternativeId]);
        return true;
    }
    if (action.type === 'duplicateTrack') {
        addCreatedTrack(state, action.payload.targetTrackId, []);
        return true;
    }
    if (action.type === 'importStemSet') {
        addCreatedTrack(state, action.payload.folderId, [action.payload.folderAlternativeId]);
        for (const stem of action.payload.stems) {
            addCreatedTrack(state, stem.trackId, [stem.trackAlternativeId, stem.clipId]);
        }
        return true;
    }
    if (action.type === 'restoreTrack') {
        addRestoredTrack(state, action.payload.trackId, action.payload.trackSnapshot);
        return true;
    }
    if (action.type === 'restoreTracks') {
        for (const restore of action.payload.restores) {
            addRestoredTrack(state, restore.trackId, restore.trackSnapshot);
        }
        return true;
    }
    return false;
}

function collectTrackRemovalIntroductions(action: AppAction, state: BatchEntityIdState): boolean {
    if (action.type === 'removeTrack' || action.type === 'discardCreatedTrack') {
        removeOwnedTrackIds(state, action.payload.trackId);
        return true;
    }
    if (action.type === 'discardCreatedTracks') {
        for (const trackId of action.payload.trackIds) {
            removeOwnedTrackIds(state, trackId);
        }
        return true;
    }
    if (action.type === 'discardImportedStemSet') {
        removeOwnedTrackIds(state, action.payload.folderId);
        for (const trackId of action.payload.stemTrackIds) {
            removeOwnedTrackIds(state, trackId);
        }
        return true;
    }
    if (action.type === 'removeAllTracks') {
        state.introducedIds.clear();
        state.alternativeClips.clear();
        return true;
    }
    return false;
}

function removeDeletedAlternative(state: BatchEntityIdState, trackId: string, alternativeId: string): void {
    state.introducedIds.delete(alternativeId);
    for (const clipId of state.alternativeClips.get(alternativeId) ?? []) {
        state.introducedIds.delete(clipId);
    }
    state.alternativeClips.delete(alternativeId);
    const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === trackId);
    for (const alternative of track?.alternatives ?? []) {
        if (alternative.id !== alternativeId) {
            continue;
        }
        for (const clip of alternative.clips) {
            state.introducedIds.delete(clip.id);
        }
    }
}

function collectEntityRemovalIntroductions(action: AppAction, state: BatchEntityIdState): boolean {
    if (action.type === 'removeClip' || action.type === 'discardDuplicatedClip' || action.type === 'discardDrawnClip') {
        state.introducedIds.delete(action.payload.clipId);
        return true;
    }
    if (action.type === 'removeDevice') {
        state.introducedIds.delete(action.payload.deviceId);
        return true;
    }
    if (action.type === 'deleteTrackAlternative') {
        removeDeletedAlternative(state, action.payload.trackId, action.payload.alternativeId);
        return true;
    }
    return false;
}

function collectPrefixIntroductions(action: AppAction, state: BatchEntityIdState): void {
    if (collectClipCreateIntroductions(action, state)) {
        return;
    }
    if (collectClipRestoreIntroductions(action, state)) {
        return;
    }
    if (collectAlternativeIntroductions(action, state)) {
        return;
    }
    if (collectDeviceIntroductions(action, state)) {
        return;
    }
    if (collectTrackCreateIntroductions(action, state)) {
        return;
    }
    if (collectTrackRemovalIntroductions(action, state)) {
        return;
    }
    collectEntityRemovalIntroductions(action, state);
}

function collectBatchEntityIds(context: HandlerValidationContext): BatchEntityIdState {
    const state = createBatchEntityIdState();
    for (const action of context.actions.slice(0, context.actionIndex)) {
        collectPrefixIntroductions(action, state);
    }
    return state;
}

function presenceAfterTrackRemoval(action: AppAction, trackId: string, present: boolean): boolean {
    if (action.type === 'removeTrack' || action.type === 'discardCreatedTrack') {
        if (action.payload.trackId === trackId) {
            return false;
        }
        return present;
    }
    if (action.type === 'discardCreatedTracks') {
        if (action.payload.trackIds.includes(trackId)) {
            return false;
        }
        return present;
    }
    if (action.type === 'discardImportedStemSet') {
        if (action.payload.folderId === trackId || action.payload.stemTrackIds.includes(trackId)) {
            return false;
        }
        return present;
    }
    if (action.type === 'removeAllTracks') {
        return false;
    }
    return present;
}

function createdTrackId(action: AppAction): string | undefined {
    if (action.type === 'addTrack') {
        return action.payload.id;
    }
    if (action.type === 'createBus') {
        return action.payload.busId;
    }
    if (action.type === 'createFolder') {
        return action.payload.folderTrackId;
    }
    if (action.type === 'duplicateTrack') {
        return action.payload.targetTrackId;
    }
    if (action.type === 'restoreTrack') {
        return action.payload.trackId;
    }
    return undefined;
}

function presenceAfterTrackCreation(action: AppAction, trackId: string, present: boolean): boolean {
    if (createdTrackId(action) === trackId) {
        return true;
    }
    if (action.type === 'restoreTracks') {
        if (action.payload.restores.some((restore) => restore.trackId === trackId)) {
            return true;
        }
        return present;
    }
    if (action.type === 'importStemSet') {
        if (action.payload.folderId === trackId) {
            return true;
        }
        if (action.payload.stems.some((stem) => stem.trackId === trackId)) {
            return true;
        }
        return present;
    }
    return present;
}

function trackIsPresentAfterPrefix(
    trackId: string,
    liveTrackIds: ReadonlySet<string>,
    context: HandlerValidationContext
): boolean {
    let present = liveTrackIds.has(trackId);
    for (const action of context.actions.slice(0, context.actionIndex)) {
        present = presenceAfterTrackRemoval(action, trackId, present);
        present = presenceAfterTrackCreation(action, trackId, present);
    }
    return present;
}

function plannedTrackHoldsId(
    context: HandlerValidationContext,
    id: string,
    state: BatchEntityIdState,
    liveTracks: ReturnType<typeof getTrackStoreState>
): boolean {
    const liveTrackIds = new Set((liveTracks?.tracks ?? []).map((track) => track.id));
    const candidateTrackIds = new Set<string>([...liveTrackIds, ...state.candidateTrackIds]);
    for (const trackId of candidateTrackIds) {
        if (!trackIsPresentAfterPrefix(trackId, liveTrackIds, context)) {
            continue;
        }
        const planned = getPlannedTrackState(context, trackId);
        if (planned !== null && trackUsesEntityId(planned, id)) {
            return true;
        }
    }
    return false;
}

/**
 * The one project-wide entity-id rule: no track, clip, device, MIDI effect,
 * alternative, held alternative clip or ghost clip may share an id. A batch
 * applies its earlier actions first, so an id freed there can be reused while
 * an id introduced there collides.
 */
export function hasProjectEntityIdCollision(id: string, context?: HandlerValidationContext): boolean {
    if (id.length === 0) {
        return true;
    }
    const state = getTrackStoreState();
    if (context === undefined) {
        return state !== null && projectUsesEntityId(state, id);
    }
    if (state !== null && projectUsesEntityId({ tracks: [], ghostClips: state.ghostClips }, id)) {
        return true;
    }
    const batch = collectBatchEntityIds(context);
    if (batch.introducedIds.has(id)) {
        return true;
    }
    return plannedTrackHoldsId(context, id, batch, state);
}

/** Whether any candidate id collides with the project, or repeats another candidate in its list. */
export function hasAnyProjectEntityIdCollision(ids: readonly string[], context?: HandlerValidationContext): boolean {
    return hasRepeatedEntityId(ids) || ids.some((id) => hasProjectEntityIdCollision(id, context));
}
