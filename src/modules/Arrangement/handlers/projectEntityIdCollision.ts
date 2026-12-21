import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { projectUsesEntityId } from '../models/ProjectEntityIds';
import { trackEntityIds, trackUsesEntityId } from '../models/TrackUsesEntityId';
import { decodeTrackSnapshot } from '../stores/trackStore';
import { getTrackStoreState } from '../useCases/getTrackStoreState';

import { getPlannedTrackState } from './getPlannedTrackState';

type IntroducedIdOwnership = Map<string, string | null>;

function addIntroducedId(
    introducedIds: IntroducedIdOwnership,
    id: string | undefined,
    ownerTrackId: string | null = null
): void {
    if (id !== undefined && id.length > 0) {
        introducedIds.set(id, ownerTrackId);
    }
}

function addOwnedIds(
    introducedIds: IntroducedIdOwnership,
    ownerTrackId: string | null,
    ids: readonly (string | undefined)[]
): void {
    for (const id of ids) {
        addIntroducedId(introducedIds, id, ownerTrackId);
    }
}

function removeOwnedTrackIds(introducedIds: IntroducedIdOwnership, trackId: string): void {
    for (const [id, owner] of introducedIds) {
        if (owner === trackId) {
            introducedIds.delete(id);
        }
    }
}

function restoreTrackSnapshotIds(action: { payload: { trackId: string; trackSnapshot: unknown } }): string[] {
    const decoded = decodeTrackSnapshot(action.payload.trackSnapshot);
    return decoded === null ? [action.payload.trackId] : trackEntityIds(decoded);
}

function collectClipAndDeviceIntroductions(action: AppAction, introducedIds: IntroducedIdOwnership): boolean {
    switch (action.type) {
        case 'addClip':
        case 'drawClip':
            addIntroducedId(introducedIds, action.payload.id, action.payload.trackId);
            return true;
        case 'duplicateClip':
        case 'duplicateClipToNextBar':
            addIntroducedId(introducedIds, action.payload.targetClipId);
            return true;
        case 'duplicateClipAt':
            addIntroducedId(introducedIds, action.payload.targetClipId, action.payload.destinationTrackId);
            return true;
        case 'splitClip':
            addIntroducedId(introducedIds, action.payload.rightClipId);
            return true;
        case 'glueClips':
            addIntroducedId(introducedIds, action.payload.targetClipId);
            return true;
        case 'restoreClip':
        case 'restoreDrawnClip':
            addIntroducedId(introducedIds, action.payload.clipId, action.payload.trackId);
            return true;
        case 'restoreClipSplitState':
            addIntroducedId(introducedIds, action.payload.clipId);
            addIntroducedId(introducedIds, action.payload.rightClipId);
            return true;
        case 'restoreClipGlueState':
            addOwnedIds(
                introducedIds,
                action.payload.replacement.trackId,
                action.payload.replacement.clips.map((clip) => clip.id)
            );
            return true;
        case 'restoreTrackClipStates':
            for (const entry of action.payload.replacement) {
                addOwnedIds(introducedIds, entry.trackId, [
                    ...entry.clips.map((clip) => clip.id),
                    ...entry.trackFields.devices.map((device) => device.id),
                    ...entry.trackFields.alternatives.flatMap((alternative) => [
                        alternative.id,
                        ...alternative.clips.map((clip) => clip.id),
                    ]),
                ]);
            }
            return true;
        case 'restoreTrackAlternativeState':
            addOwnedIds(introducedIds, action.payload.trackId, [
                ...action.payload.replacement.alternatives.map((alternative) => alternative.id),
                ...action.payload.replacement.clips.map((clip) => clip.id),
            ]);
            return true;
        case 'createTrackAlternative':
            addIntroducedId(introducedIds, action.payload.alternativeId, action.payload.trackId);
            return true;
        case 'addDevice':
            addIntroducedId(introducedIds, action.payload.deviceId, action.payload.trackId);
            return true;
        case 'restoreDevice':
            addOwnedIds(introducedIds, action.payload.trackId, [
                action.payload.deviceSnapshot.id,
                ...(action.payload.batchRestoreDevices ?? []).map((restore) => restore.deviceId),
            ]);
            return true;
        default:
            return false;
    }
}

function collectTrackIntroductions(
    action: AppAction,
    introducedIds: IntroducedIdOwnership,
    candidateTrackIds: Set<string>
): boolean {
    const addTrack = (trackId: string | undefined, ids: readonly (string | undefined)[]): void => {
        if (trackId === undefined) {
            addOwnedIds(introducedIds, null, ids);
            return;
        }
        candidateTrackIds.add(trackId);
        addOwnedIds(introducedIds, trackId, [trackId, ...ids]);
    };

    switch (action.type) {
        case 'addTrack':
            addTrack(action.payload.id, [action.payload.initialAlternativeId, action.payload.initialDeviceId]);
            return true;
        case 'createBus':
            addTrack(action.payload.busId, [action.payload.initialAlternativeId]);
            return true;
        case 'createFolder':
            addTrack(action.payload.folderTrackId, [action.payload.initialAlternativeId]);
            return true;
        case 'duplicateTrack':
            addTrack(action.payload.targetTrackId, []);
            return true;
        case 'importStemSet':
            addTrack(action.payload.folderId, [action.payload.folderAlternativeId]);
            for (const stem of action.payload.stems) {
                addTrack(stem.trackId, [stem.trackAlternativeId, stem.clipId]);
            }
            return true;
        case 'restoreTrack': {
            candidateTrackIds.add(action.payload.trackId);
            addOwnedIds(introducedIds, action.payload.trackId, restoreTrackSnapshotIds(action));
            return true;
        }
        case 'restoreTracks':
            for (const restore of action.payload.restores) {
                candidateTrackIds.add(restore.trackId);
                addOwnedIds(introducedIds, restore.trackId, restoreTrackSnapshotIds({ payload: restore }));
            }
            return true;
        case 'removeTrack':
        case 'discardCreatedTrack':
            removeOwnedTrackIds(introducedIds, action.payload.trackId);
            return true;
        case 'discardCreatedTracks':
            for (const trackId of action.payload.trackIds) {
                removeOwnedTrackIds(introducedIds, trackId);
            }
            return true;
        case 'discardImportedStemSet':
            removeOwnedTrackIds(introducedIds, action.payload.folderId);
            for (const trackId of action.payload.stemTrackIds) {
                removeOwnedTrackIds(introducedIds, trackId);
            }
            return true;
        case 'removeAllTracks':
            introducedIds.clear();
            return true;
        case 'removeClip':
        case 'discardDuplicatedClip':
        case 'discardDrawnClip':
            introducedIds.delete(action.payload.clipId);
            return true;
        case 'removeDevice':
            introducedIds.delete(action.payload.deviceId);
            return true;
        default:
            return false;
    }
}

function collectBatchEntityIds(context: HandlerValidationContext): {
    introducedIds: IntroducedIdOwnership;
    candidateTrackIds: Set<string>;
} {
    const introducedIds: IntroducedIdOwnership = new Map();
    const candidateTrackIds = new Set<string>();
    for (const action of context.actions.slice(0, context.actionIndex)) {
        if (collectClipAndDeviceIntroductions(action, introducedIds)) {
            continue;
        }
        collectTrackIntroductions(action, introducedIds, candidateTrackIds);
    }
    return { introducedIds, candidateTrackIds };
}

function trackIsPresentAfterPrefix(
    trackId: string,
    liveTrackIds: ReadonlySet<string>,
    context: HandlerValidationContext
): boolean {
    let present = liveTrackIds.has(trackId);
    for (const action of context.actions.slice(0, context.actionIndex)) {
        switch (action.type) {
            case 'removeTrack':
            case 'discardCreatedTrack':
                if (action.payload.trackId === trackId) {
                    present = false;
                }
                break;
            case 'discardCreatedTracks':
                if (action.payload.trackIds.includes(trackId)) {
                    present = false;
                }
                break;
            case 'discardImportedStemSet':
                if (action.payload.folderId === trackId || action.payload.stemTrackIds.includes(trackId)) {
                    present = false;
                }
                break;
            case 'removeAllTracks':
                present = false;
                break;
            case 'addTrack':
                if (action.payload.id === trackId) {
                    present = true;
                }
                break;
            case 'createBus':
                if (action.payload.busId === trackId) {
                    present = true;
                }
                break;
            case 'createFolder':
                if (action.payload.folderTrackId === trackId) {
                    present = true;
                }
                break;
            case 'duplicateTrack':
                if (action.payload.targetTrackId === trackId) {
                    present = true;
                }
                break;
            case 'restoreTrack':
                if (action.payload.trackId === trackId) {
                    present = true;
                }
                break;
            case 'restoreTracks':
                if (action.payload.restores.some((restore) => restore.trackId === trackId)) {
                    present = true;
                }
                break;
            case 'importStemSet':
                if (
                    action.payload.folderId === trackId ||
                    action.payload.stems.some((stem) => stem.trackId === trackId)
                ) {
                    present = true;
                }
                break;
            default:
                break;
        }
    }
    return present;
}

/**
 * The one project-wide entity-id rule: no track, clip, device, MIDI effect,
 * alternative, alternative clip or ghost clip may share an id. A batch applies
 * its earlier actions first, so an id freed there can be reused while an id
 * introduced there collides.
 */
export function hasProjectEntityIdCollision(id: string, context?: HandlerValidationContext): boolean {
    if (id.length === 0) {
        return true;
    }
    const state = getTrackStoreState();
    if (context === undefined) {
        return state !== null && projectUsesEntityId(state, id);
    }
    if (state?.ghostClips?.some((clip) => clip.id === id) === true) {
        return true;
    }
    const batch = collectBatchEntityIds(context);
    if (batch.introducedIds.has(id)) {
        return true;
    }
    const liveTrackIds = new Set((state?.tracks ?? []).map((track) => track.id));
    const candidateTrackIds = new Set<string>([...liveTrackIds, ...batch.candidateTrackIds]);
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
