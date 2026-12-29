import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { hasRepeatedEntityId, projectUsesEntityId } from '../models/ProjectEntityIds';
import { getHeldClips } from '../models/TrackAlternativeClips';
import { trackEntityIds, trackUsesEntityId } from '../models/TrackUsesEntityId';
import { decodeTrackSnapshot } from '../stores/trackSnapshotDecode';
import { getTrackStoreState } from '../useCases/getTrackStoreState';

import { getPlannedTrackState } from './getPlannedTrackState';
import {
    addShadowClip,
    addShadowClipBesideSource,
    createShadowTrackAlternative,
    hasAlternativeSnapshotClips,
    removeShadowClip,
    replaceShadowClipIds,
    replaceShadowClips,
    setShadowCreatedTrack,
    setShadowTrackFromSnapshot,
    shadowTrackContainingClip,
    shadowTrackFor,
    shadowTrackFromTrack,
    switchShadowTrackAlternative,
    type AlternativeStateSnapshot,
    type ShadowTrack,
} from './projectEntityIdCollisionShadowTracks';

type IntroducedIdOwnership = Map<string, string | null>;

type BatchEntityIdState = {
    readonly introducedIds: IntroducedIdOwnership;
    readonly candidateTrackIds: Set<string>;
    readonly alternativeClips: Map<string, Set<string>>;
    readonly freedIdsByTrack: Map<string, Set<string>>;
    readonly shadowTracks: Map<string, ShadowTrack>;
};

function createBatchEntityIdState(): BatchEntityIdState {
    return {
        introducedIds: new Map(),
        candidateTrackIds: new Set(),
        alternativeClips: new Map(),
        freedIdsByTrack: new Map(),
        shadowTracks: new Map(),
    };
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

function addFreedIds(state: BatchEntityIdState, trackId: string, ids: readonly string[]): void {
    let freed = state.freedIdsByTrack.get(trackId);
    if (freed === undefined) {
        freed = new Set();
        state.freedIdsByTrack.set(trackId, freed);
    }
    for (const id of ids) {
        if (id.length === 0) {
            continue;
        }
        state.introducedIds.delete(id);
        state.alternativeClips.delete(id);
        for (const clipIds of state.alternativeClips.values()) {
            clipIds.delete(id);
        }
        freed.add(id);
    }
}

function addFreedClipIds(
    state: BatchEntityIdState,
    trackId: string,
    expectedClips: readonly { readonly id: string }[],
    replacementClips: readonly { readonly id: string }[]
): void {
    const replacementIds = new Set(replacementClips.map((clip) => clip.id));
    const freedIds = expectedClips.filter((clip) => !replacementIds.has(clip.id)).map((clip) => clip.id);
    addFreedIds(state, trackId, freedIds);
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
    state.shadowTracks.delete(trackId);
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
    state.shadowTracks.set(trackId, shadowTrackFromTrack(decoded));
    for (const alternative of decoded.alternatives) {
        rememberAlternativeClips(
            state,
            alternative.id,
            alternative.clips.map((clip) => clip.id)
        );
    }
}

function addShadowClipBesideSourceIntroduction(
    state: BatchEntityIdState,
    sourceClipId: string,
    targetClipId: string | undefined
): void {
    const ownerTrackId = shadowTrackContainingClip(state.shadowTracks, [sourceClipId])?.id;
    addIntroducedId(state, targetClipId, ownerTrackId);
    addShadowClipBesideSource(state.shadowTracks, sourceClipId, targetClipId);
}

function collectClipCreateIntroductions(action: AppAction, state: BatchEntityIdState): boolean {
    if (action.type === 'addClip' || action.type === 'drawClip') {
        addIntroducedId(state, action.payload.id, action.payload.trackId);
        addShadowClip(state.shadowTracks, action.payload.trackId, action.payload.id);
        return true;
    }
    if (action.type === 'duplicateClip' || action.type === 'duplicateClipToNextBar') {
        addShadowClipBesideSourceIntroduction(state, action.payload.clipId, action.payload.targetClipId);
        return true;
    }
    if (action.type === 'duplicateClipAt') {
        addIntroducedId(state, action.payload.targetClipId, action.payload.destinationTrackId);
        addShadowClip(state.shadowTracks, action.payload.destinationTrackId, action.payload.targetClipId);
        return true;
    }
    if (action.type === 'splitClip') {
        addShadowClipBesideSourceIntroduction(state, action.payload.clipId, action.payload.rightClipId);
        return true;
    }
    if (action.type === 'glueClips') {
        const { expected, replacement } = action.payload;
        if (expected !== undefined && replacement !== undefined) {
            addIntroducedId(state, action.payload.targetClipId, expected.trackId);
            addFreedClipIds(state, expected.trackId, expected.clips, replacement.clips);
            replaceShadowClips(state.shadowTracks, expected.trackId, expected.clips, replacement.clips);
        } else {
            const track = shadowTrackContainingClip(state.shadowTracks, action.payload.clipIds);
            addIntroducedId(state, action.payload.targetClipId, track?.id);
            if (track !== undefined) {
                addFreedIds(state, track.id, action.payload.clipIds);
                replaceShadowClipIds(state.shadowTracks, track.id, action.payload.clipIds, action.payload.targetClipId);
            }
        }
        return true;
    }
    return false;
}

function collectClipRestoreIntroductions(action: AppAction, state: BatchEntityIdState): boolean {
    if (action.type === 'restoreClip' || action.type === 'restoreDrawnClip') {
        addIntroducedId(state, action.payload.clipId, action.payload.trackId);
        addShadowClip(state.shadowTracks, action.payload.trackId, action.payload.clipId);
        return true;
    }
    if (action.type === 'restoreClipSplitState') {
        const { expected, replacement } = action.payload;
        const expectedClips = [expected.leftClip];
        const replacementClips = [replacement.leftClip];
        if (expected.rightClip !== null) {
            expectedClips.push(expected.rightClip);
        }
        if (replacement.rightClip !== null) {
            replacementClips.push(replacement.rightClip);
        }
        addOwnedIds(
            state,
            replacement.trackId,
            replacementClips.map((clip) => clip.id)
        );
        addFreedClipIds(state, replacement.trackId, expectedClips, replacementClips);
        replaceShadowClips(state.shadowTracks, replacement.trackId, expectedClips, replacementClips);
        return true;
    }
    if (action.type === 'restoreClipGlueState') {
        const { expected, replacement } = action.payload;
        addOwnedIds(
            state,
            replacement.trackId,
            replacement.clips.map((clip) => clip.id)
        );
        addFreedClipIds(state, replacement.trackId, expected.clips, replacement.clips);
        replaceShadowClips(state.shadowTracks, replacement.trackId, expected.clips, replacement.clips);
        return true;
    }
    return false;
}

function alternativeSnapshotEntityIds(snapshot: AlternativeStateSnapshot): string[] {
    const ids = snapshot.clips.map((clip) => clip.id);
    for (const alternative of snapshot.alternatives) {
        ids.push(alternative.id);
        if (alternative.id === snapshot.activeAlternativeId || !hasAlternativeSnapshotClips(alternative)) {
            continue;
        }
        ids.push(...alternative.clips.map((clip) => clip.id));
    }
    return ids;
}

type TrackClipStateEntry = Extract<AppAction, { type: 'restoreTrackClipStates' }>['payload']['replacement'][number];

function trackClipStateEntityIds(entry: TrackClipStateEntry): string[] {
    return [
        ...entry.trackFields.devices.map((device) => device.id),
        ...alternativeSnapshotEntityIds({
            alternatives: entry.trackFields.alternatives,
            activeAlternativeId: entry.trackFields.activeAlternativeId,
            clips: entry.clips,
        }),
    ];
}

function addTrackClipStateReplacement(
    state: BatchEntityIdState,
    action: Extract<AppAction, { type: 'restoreTrackClipStates' }>
): void {
    const expectedByTrackId = new Map(action.payload.expected.map((entry) => [entry.trackId, entry]));
    for (const entry of action.payload.replacement) {
        const replacementIds = trackClipStateEntityIds(entry);
        addOwnedIds(state, entry.trackId, replacementIds);
        setShadowTrackFromSnapshot(state.shadowTracks, entry.trackId, {
            alternatives: entry.trackFields.alternatives,
            activeAlternativeId: entry.trackFields.activeAlternativeId,
            clips: entry.clips,
        });
        for (const alternative of entry.trackFields.alternatives) {
            if (alternative.id === entry.trackFields.activeAlternativeId) {
                continue;
            }
            rememberAlternativeClips(
                state,
                alternative.id,
                alternative.clips.map((clip) => clip.id)
            );
        }
        const expectedEntry = expectedByTrackId.get(entry.trackId);
        if (expectedEntry === undefined) {
            continue;
        }
        const replacementIdSet = new Set(replacementIds);
        const freedIds = trackClipStateEntityIds(expectedEntry).filter((id) => !replacementIdSet.has(id));
        addFreedIds(state, entry.trackId, freedIds);
    }
}

function collectAlternativeIntroductions(action: AppAction, state: BatchEntityIdState): boolean {
    if (action.type === 'restoreTrackClipStates') {
        addTrackClipStateReplacement(state, action);
        return true;
    }
    if (action.type === 'restoreTrackAlternativeState') {
        const { trackId, expected, replacement } = action.payload;
        const replacementIds = alternativeSnapshotEntityIds(replacement);
        addOwnedIds(state, trackId, replacementIds);
        for (const alternative of replacement.alternatives) {
            if (alternative.id === replacement.activeAlternativeId || !hasAlternativeSnapshotClips(alternative)) {
                continue;
            }
            const clipIds = alternative.clips.map((clip) => clip.id);
            rememberAlternativeClips(state, alternative.id, clipIds);
        }
        const activeClipIds = replacement.clips.map((clip) => clip.id);
        if (typeof replacement.activeAlternativeId === 'string') {
            rememberAlternativeClips(state, replacement.activeAlternativeId, activeClipIds);
        }
        const replacementIdSet = new Set(replacementIds);
        const freedIds = alternativeSnapshotEntityIds(expected).filter((id) => !replacementIdSet.has(id));
        addFreedIds(state, trackId, freedIds);
        setShadowTrackFromSnapshot(state.shadowTracks, trackId, replacement);
        return true;
    }
    if (action.type === 'createTrackAlternative') {
        addIntroducedId(state, action.payload.alternativeId, action.payload.trackId);
        createShadowTrackAlternative(state.shadowTracks, action.payload.trackId, action.payload.alternativeId);
        return true;
    }
    if (action.type === 'switchTrackAlternative') {
        switchShadowTrackAlternative(state.shadowTracks, action.payload.trackId, action.payload.alternativeId);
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
        setShadowCreatedTrack(state.shadowTracks, action.payload.id, action.payload.initialAlternativeId, []);
        return true;
    }
    if (action.type === 'createBus') {
        addCreatedTrack(state, action.payload.busId, [action.payload.initialAlternativeId]);
        setShadowCreatedTrack(state.shadowTracks, action.payload.busId, action.payload.initialAlternativeId, []);
        return true;
    }
    if (action.type === 'createFolder') {
        addCreatedTrack(state, action.payload.folderTrackId, [action.payload.initialAlternativeId]);
        setShadowCreatedTrack(
            state.shadowTracks,
            action.payload.folderTrackId,
            action.payload.initialAlternativeId,
            []
        );
        return true;
    }
    if (action.type === 'duplicateTrack') {
        addCreatedTrack(state, action.payload.targetTrackId, []);
        return true;
    }
    if (action.type === 'importStemSet') {
        addCreatedTrack(state, action.payload.folderId, [action.payload.folderAlternativeId]);
        setShadowCreatedTrack(state.shadowTracks, action.payload.folderId, action.payload.folderAlternativeId, []);
        for (const stem of action.payload.stems) {
            addCreatedTrack(state, stem.trackId, [stem.trackAlternativeId, stem.clipId]);
            setShadowCreatedTrack(state.shadowTracks, stem.trackId, stem.trackAlternativeId, [stem.clipId]);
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
        state.shadowTracks.clear();
        return true;
    }
    return false;
}

function removeDeletedAlternative(state: BatchEntityIdState, alternativeId: string): void {
    state.introducedIds.delete(alternativeId);
    for (const clipId of state.alternativeClips.get(alternativeId) ?? []) {
        state.introducedIds.delete(clipId);
    }
    state.alternativeClips.delete(alternativeId);
}

function addDeletedAlternativeFreedIds(
    state: BatchEntityIdState,
    action: Extract<AppAction, { type: 'deleteTrackAlternative' }>
): void {
    const { trackId, alternativeId, fallbackAlternativeId } = action.payload;
    const track = shadowTrackFor(state.shadowTracks, trackId);
    if (track === undefined) {
        return;
    }
    if (track.alternatives.length <= 1 || !track.alternatives.some((alternative) => alternative.id === alternativeId)) {
        return;
    }
    const remaining = track.alternatives.filter((alternative) => alternative.id !== alternativeId);
    let afterTrack = { ...track, alternatives: remaining };
    if (track.activeAlternativeId === alternativeId) {
        const fallback = remaining.find((alternative) => alternative.id === fallbackAlternativeId) ?? remaining[0];
        if (fallback === undefined) {
            return;
        }
        afterTrack = { ...afterTrack, activeAlternativeId: fallback.id, clips: [...fallback.clips] };
    }
    const heldAfter = new Set(getHeldClips(afterTrack).map((clip) => clip.id));
    const freedClipIds = getHeldClips(track)
        .filter((clip) => !heldAfter.has(clip.id))
        .map((clip) => clip.id);
    addFreedIds(state, trackId, [alternativeId, ...freedClipIds]);
    state.shadowTracks.set(trackId, afterTrack);
}

function collectEntityRemovalIntroductions(action: AppAction, state: BatchEntityIdState): boolean {
    if (action.type === 'removeClip' || action.type === 'discardDuplicatedClip' || action.type === 'discardDrawnClip') {
        state.introducedIds.delete(action.payload.clipId);
        removeShadowClip(state.shadowTracks, action.payload.clipId);
        return true;
    }
    if (action.type === 'removeDevice') {
        state.introducedIds.delete(action.payload.deviceId);
        return true;
    }
    if (action.type === 'deleteTrackAlternative') {
        removeDeletedAlternative(state, action.payload.alternativeId);
        addDeletedAlternativeFreedIds(state, action);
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
        if (state.freedIdsByTrack.get(trackId)?.has(id) === true) {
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
