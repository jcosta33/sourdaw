import { type Track, type TrackStoreState } from '#/modules/Arrangement/stores';
import { type HandlerDescribeResult } from '#/utils/handlerContract';

import {
    type AutoOrganizeFolderGuardSnapshot,
    type AutoOrganizeFolderRestoreSnapshot,
    type AutoOrganizeTrackStateSnapshot,
} from '../../events/aiRuntimeAppActions';

import { type AutoOrganizePayload } from './autoOrganizeProjectGuards';

function toTrackSnapshot(track: Track): AutoOrganizeTrackStateSnapshot {
    return {
        trackId: track.id,
        name: track.name,
        color: track.color,
        parentId: track.parentId,
    };
}

export function captureAutoOrganizeBeforeSnapshot(trackState: TrackStoreState): {
    beforeTracksById: Map<string, AutoOrganizeTrackStateSnapshot>;
    beforeTrackOrder: string[];
} {
    const beforeTracksById = new Map<string, AutoOrganizeTrackStateSnapshot>();
    const beforeTrackOrder: string[] = [];
    for (const track of trackState.tracks) {
        beforeTracksById.set(track.id, toTrackSnapshot(track));
        beforeTrackOrder.push(track.id);
    }
    return { beforeTracksById, beforeTrackOrder };
}

function collectTrackStateDiff(
    beforeTracksById: ReadonlyMap<string, AutoOrganizeTrackStateSnapshot>,
    afterTracks: readonly Track[]
): {
    expectedTracks: AutoOrganizeTrackStateSnapshot[];
    replacementTracks: AutoOrganizeTrackStateSnapshot[];
} {
    const expectedTracks: AutoOrganizeTrackStateSnapshot[] = [];
    const replacementTracks: AutoOrganizeTrackStateSnapshot[] = [];
    for (const afterTrack of afterTracks) {
        const before = beforeTracksById.get(afterTrack.id);
        if (!before) {
            continue;
        }
        if (
            before.name !== afterTrack.name ||
            before.color !== afterTrack.color ||
            before.parentId !== afterTrack.parentId
        ) {
            expectedTracks.push(before);
            replacementTracks.push(toTrackSnapshot(afterTrack));
        }
    }
    return { expectedTracks, replacementTracks };
}

function collectCreatedFolderSnapshots(
    afterTracks: readonly Track[],
    createdFolderIds: readonly string[]
): {
    expectedFolders: AutoOrganizeFolderGuardSnapshot[];
    removeFolderIds: string[];
    restoreFolders: AutoOrganizeFolderRestoreSnapshot[];
} {
    const createdFolderSet = new Set(createdFolderIds);
    const expectedFolders: AutoOrganizeFolderGuardSnapshot[] = [];
    const removeFolderIds: string[] = [];
    const restoreFolders: AutoOrganizeFolderRestoreSnapshot[] = [];
    for (const [index, track] of afterTracks.entries()) {
        if (!createdFolderSet.has(track.id)) {
            continue;
        }
        const childIds = afterTracks
            .filter((candidate) => candidate.parentId === track.id)
            .map((candidate) => candidate.id);
        const trackJson = JSON.stringify(track);
        removeFolderIds.push(track.id);
        expectedFolders.push({
            folderId: track.id,
            name: track.name,
            color: track.color,
            parentId: track.parentId,
            childIds,
            trackJson,
        });
        restoreFolders.push({
            folderId: track.id,
            index,
            trackJson,
        });
    }
    return { expectedFolders, removeFolderIds, restoreFolders };
}

export function populateAutoOrganizeHistoryActions(input: {
    result: HandlerDescribeResult;
    beforeTracksById: ReadonlyMap<string, AutoOrganizeTrackStateSnapshot>;
    beforeTrackOrder: readonly string[];
    afterState: TrackStoreState;
    createdFolderIds: readonly string[];
}): boolean {
    const { result, beforeTracksById, beforeTrackOrder, afterState, createdFolderIds } = input;
    const { expectedTracks, replacementTracks } = collectTrackStateDiff(beforeTracksById, afterState.tracks);
    const { expectedFolders, removeFolderIds, restoreFolders } = collectCreatedFolderSnapshots(
        afterState.tracks,
        createdFolderIds
    );
    if (expectedTracks.length === 0 && removeFolderIds.length === 0) {
        return false;
    }

    const afterTrackOrder = afterState.tracks.map((track) => track.id);
    const trackOrderChanged =
        afterTrackOrder.length !== beforeTrackOrder.length ||
        afterTrackOrder.some((id, index) => id !== beforeTrackOrder[index]);

    const inversePayload: AutoOrganizePayload = { tracks: [] };
    const redoPayload: AutoOrganizePayload = { tracks: [] };
    if (expectedTracks.length > 0) {
        inversePayload.expectedTracks = replacementTracks;
        inversePayload.replacementTracks = expectedTracks;
        redoPayload.expectedTracks = expectedTracks;
        redoPayload.replacementTracks = replacementTracks;
    }
    if (removeFolderIds.length > 0) {
        inversePayload.expectedFolders = expectedFolders;
        inversePayload.removeFolderIds = removeFolderIds;
    }
    if (restoreFolders.length > 0) {
        redoPayload.restoreFolders = restoreFolders;
    }
    if (trackOrderChanged) {
        inversePayload.expectedTrackOrder = afterTrackOrder;
        inversePayload.replacementTrackOrder = [...beforeTrackOrder];
        redoPayload.expectedTrackOrder = [...beforeTrackOrder];
        redoPayload.replacementTrackOrder = afterTrackOrder;
    }

    result.inverseAction = { type: 'autoOrganizeProject', payload: inversePayload };
    result.redoAction = { type: 'autoOrganizeProject', payload: redoPayload };
    return true;
}
