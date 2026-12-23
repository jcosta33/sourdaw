import { sanitizeTrackSnapshot, type Track, type TrackStoreState } from '#/modules/Arrangement/stores';
import { type HandlerDescribeResult } from '#/utils/handlerContract';

import {
    type AiRuntimeAppAction,
    type AutoOrganizeFolderGuardSnapshot,
    type AutoOrganizeFolderRestoreSnapshot,
    type AutoOrganizeTrackStateSnapshot,
} from '../../events/aiRuntimeAppActions';

export type AutoOrganizeProjectAction = Extract<AiRuntimeAppAction, { type: 'autoOrganizeProject' }>;
export type AutoOrganizePayload = AutoOrganizeProjectAction['payload'];

function hasUniqueIds(ids: readonly string[]): boolean {
    return new Set(ids).size === ids.length;
}

function setsEqual(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
    if (left.size !== right.size) {
        return false;
    }
    for (const item of left) {
        if (!right.has(item)) {
            return false;
        }
    }
    return true;
}

function trackOrderMatches(tracks: readonly Track[], targetOrder: readonly string[]): boolean {
    const targetIdSet = new Set(targetOrder);
    const liveIds = new Set(tracks.map((track) => track.id));
    const liveSubset = tracks.filter((track) => targetIdSet.has(track.id)).map((track) => track.id);
    const expectedSubset = targetOrder.filter((id) => liveIds.has(id));
    return liveSubset.length === expectedSubset.length && liveSubset.every((id, index) => id === expectedSubset[index]);
}

function reorderSubset(tracks: readonly Track[], targetOrder: readonly string[]): Track[] {
    const targetIdSet = new Set(targetOrder);
    const tracksById = new Map(tracks.map((track) => [track.id, track] as const));
    const orderedSubset: Track[] = [];
    for (const id of targetOrder) {
        const track = tracksById.get(id);
        if (track) {
            orderedSubset.push(track);
        }
    }
    let subsetCursor = 0;
    return tracks.map((track) => {
        if (!targetIdSet.has(track.id)) {
            return track;
        }
        const replacement = orderedSubset[subsetCursor];
        subsetCursor += 1;
        return replacement ?? track;
    });
}

function parseRestoreFolder(snapshot: AutoOrganizeFolderRestoreSnapshot): Track | null {
    if (!Number.isInteger(snapshot.index) || snapshot.index < 0) {
        return null;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(snapshot.trackJson);
    } catch {
        return null;
    }
    const normalized = sanitizeTrackSnapshot({ tracks: [parsed], selectedTrackId: null });
    if (normalized.tracks.length !== 1) {
        return null;
    }
    const folder = normalized.tracks[0];
    if (
        !folder ||
        folder.kind !== 'folder' ||
        folder.id !== snapshot.folderId ||
        folder.clips.length > 0 ||
        folder.devices.length > 0 ||
        JSON.stringify(folder) !== snapshot.trackJson
    ) {
        return null;
    }
    return folder;
}

function collectTrackIdentities(track: Track): {
    clipIds: Set<string>;
    deviceIds: Set<string>;
    alternativeIds: Set<string>;
} {
    const clipIds = new Set<string>();
    const deviceIds = new Set<string>();
    const alternativeIds = new Set<string>();
    for (const clip of track.clips) {
        clipIds.add(clip.id);
    }
    for (const alternative of track.alternatives) {
        alternativeIds.add(alternative.id);
        for (const clip of alternative.clips) {
            clipIds.add(clip.id);
        }
    }
    for (const device of track.devices) {
        deviceIds.add(device.id);
    }
    for (const midiFx of track.midiFx) {
        deviceIds.add(midiFx.id);
    }
    return { clipIds, deviceIds, alternativeIds };
}

function hasIncomingRouting(tracks: readonly Track[], folderId: string): boolean {
    return tracks.some(
        (track) =>
            track.id !== folderId &&
            (track.outputId === folderId || track.sends.some((send) => send.busId === folderId))
    );
}

type SeenIdentities = {
    trackIds: Set<string>;
    clipIds: Set<string>;
    deviceIds: Set<string>;
    alternativeIds: Set<string>;
};

function hasFolderIdentityCollision(trackState: TrackStoreState, folder: Track, seen: SeenIdentities): boolean {
    if (seen.trackIds.has(folder.id)) {
        return true;
    }
    seen.trackIds.add(folder.id);
    const identities = collectTrackIdentities(folder);
    for (const clipId of identities.clipIds) {
        if (seen.clipIds.has(clipId) || (trackState.ghostClips?.some((clip) => clip.id === clipId) ?? false)) {
            return true;
        }
        seen.clipIds.add(clipId);
    }
    for (const deviceId of identities.deviceIds) {
        if (seen.deviceIds.has(deviceId)) {
            return true;
        }
        seen.deviceIds.add(deviceId);
    }
    for (const alternativeId of identities.alternativeIds) {
        if (seen.alternativeIds.has(alternativeId)) {
            return true;
        }
        seen.alternativeIds.add(alternativeId);
    }
    return false;
}

export function isGuardedAutoOrganizePayload(payload: AutoOrganizePayload): boolean {
    return (
        payload.expectedTracks !== undefined ||
        payload.replacementTracks !== undefined ||
        payload.expectedFolders !== undefined ||
        payload.removeFolderIds !== undefined ||
        payload.restoreFolders !== undefined ||
        payload.expectedTrackOrder !== undefined ||
        payload.replacementTrackOrder !== undefined
    );
}

function areTrackPairsValid(payload: AutoOrganizePayload): boolean {
    const { expectedTracks, replacementTracks } = payload;
    if (expectedTracks === undefined && replacementTracks === undefined) {
        return true;
    }
    if (!expectedTracks || !replacementTracks || expectedTracks.length !== replacementTracks.length) {
        return false;
    }
    const expectedIds = expectedTracks.map((entry) => entry.trackId);
    const replacementIds = replacementTracks.map((entry) => entry.trackId);
    return (
        hasUniqueIds(expectedIds) &&
        hasUniqueIds(replacementIds) &&
        setsEqual(new Set(expectedIds), new Set(replacementIds))
    );
}

function areRemovedFoldersValid(payload: AutoOrganizePayload): boolean {
    if (payload.removeFolderIds === undefined && payload.expectedFolders === undefined) {
        return true;
    }
    const removeIds = payload.removeFolderIds ?? [];
    const expectedFolders = payload.expectedFolders ?? [];
    const expectedFolderIds = expectedFolders.map((folder) => folder.folderId);
    return (
        removeIds.length === expectedFolders.length &&
        hasUniqueIds(removeIds) &&
        hasUniqueIds(expectedFolderIds) &&
        setsEqual(new Set(removeIds), new Set(expectedFolderIds))
    );
}

function areFolderFieldsValid(payload: AutoOrganizePayload): boolean {
    const removeIds = payload.removeFolderIds ?? [];
    const restoreFolders = payload.restoreFolders ?? [];
    if (removeIds.length > 0 && restoreFolders.length > 0) {
        return false;
    }
    if (!areRemovedFoldersValid(payload)) {
        return false;
    }
    if (restoreFolders.length === 0) {
        return true;
    }
    return (
        hasUniqueIds(restoreFolders.map((folder) => folder.folderId)) &&
        restoreFolders.every((snapshot) => parseRestoreFolder(snapshot) !== null)
    );
}

function areTrackOrdersValid(payload: AutoOrganizePayload): boolean {
    const { expectedTrackOrder, replacementTrackOrder } = payload;
    if (expectedTrackOrder === undefined && replacementTrackOrder === undefined) {
        return true;
    }
    if (!expectedTrackOrder || !replacementTrackOrder) {
        return false;
    }
    return hasUniqueIds(expectedTrackOrder) && hasUniqueIds(replacementTrackOrder);
}

function hasAnyGuardedMutation(payload: AutoOrganizePayload): boolean {
    const expectedCount = payload.expectedTracks?.length ?? 0;
    const replacementCount = payload.replacementTracks?.length ?? 0;
    const hasTrackMutation = expectedCount > 0 && replacementCount > 0;
    const hasRemoveMutation = (payload.removeFolderIds?.length ?? 0) > 0;
    const hasRestoreMutation = (payload.restoreFolders?.length ?? 0) > 0;
    return hasTrackMutation || hasRemoveMutation || hasRestoreMutation;
}

export function isValidGuardedAutoOrganizePayload(payload: AutoOrganizePayload): boolean {
    if (!hasAnyGuardedMutation(payload)) {
        return false;
    }
    return areTrackPairsValid(payload) && areFolderFieldsValid(payload) && areTrackOrdersValid(payload);
}

function expectedFolderMatchesLive(tracks: readonly Track[], expected: AutoOrganizeFolderGuardSnapshot): boolean {
    const folder = tracks.find((track) => track.id === expected.folderId);
    if (
        !folder ||
        folder.kind !== 'folder' ||
        folder.name !== expected.name ||
        folder.color !== expected.color ||
        folder.parentId !== expected.parentId ||
        folder.devices.length > 0 ||
        folder.clips.length > 0 ||
        hasIncomingRouting(tracks, expected.folderId)
    ) {
        return false;
    }
    const liveChildIds = new Set(
        tracks.filter((track) => track.parentId === expected.folderId).map((track) => track.id)
    );
    return setsEqual(liveChildIds, new Set(expected.childIds));
}

function canRestoreAllFolders(
    trackState: TrackStoreState,
    restoreFolders: readonly AutoOrganizeFolderRestoreSnapshot[],
    postMutationTrackIds: ReadonlySet<string>
): boolean {
    const seen: SeenIdentities = {
        trackIds: new Set(trackState.tracks.map((track) => track.id)),
        clipIds: new Set<string>(),
        deviceIds: new Set<string>(),
        alternativeIds: new Set<string>(),
    };
    for (const track of trackState.tracks) {
        const identities = collectTrackIdentities(track);
        for (const clipId of identities.clipIds) {
            seen.clipIds.add(clipId);
        }
        for (const deviceId of identities.deviceIds) {
            seen.deviceIds.add(deviceId);
        }
        for (const alternativeId of identities.alternativeIds) {
            seen.alternativeIds.add(alternativeId);
        }
    }
    for (const snapshot of restoreFolders) {
        const parsed = parseRestoreFolder(snapshot);
        if (!parsed) {
            return false;
        }
        if (hasFolderIdentityCollision(trackState, parsed, seen)) {
            return false;
        }
        if (parsed.parentId !== null && !postMutationTrackIds.has(parsed.parentId)) {
            return false;
        }
    }
    return true;
}

function expectedTracksMatchLive(
    tracksById: ReadonlyMap<string, Track>,
    expectedTracks: readonly AutoOrganizeTrackStateSnapshot[]
): boolean {
    return expectedTracks.every((expected) => {
        const live = tracksById.get(expected.trackId);
        return (
            live !== undefined &&
            live.name === expected.name &&
            live.color === expected.color &&
            live.parentId === expected.parentId
        );
    });
}

function buildPostMutationTrackIds(tracks: readonly Track[], payload: AutoOrganizePayload): Set<string> {
    const postMutationTrackIds = new Set(tracks.map((track) => track.id));
    for (const folderId of payload.removeFolderIds ?? []) {
        postMutationTrackIds.delete(folderId);
    }
    for (const folder of payload.restoreFolders ?? []) {
        postMutationTrackIds.add(folder.folderId);
    }
    return postMutationTrackIds;
}

function replacementTracksValid(
    tracksById: ReadonlyMap<string, Track>,
    replacementTracks: readonly AutoOrganizeTrackStateSnapshot[],
    postMutationTrackIds: ReadonlySet<string>
): boolean {
    return replacementTracks.every(
        (replacement) =>
            tracksById.has(replacement.trackId) &&
            (replacement.parentId === null || postMutationTrackIds.has(replacement.parentId))
    );
}

export function canApplyGuardedAutoOrganize(trackState: TrackStoreState | null, payload: AutoOrganizePayload): boolean {
    if (!trackState || !isValidGuardedAutoOrganizePayload(payload)) {
        return false;
    }
    const tracksById = new Map(trackState.tracks.map((track) => [track.id, track] as const));
    if (!expectedTracksMatchLive(tracksById, payload.expectedTracks ?? [])) {
        return false;
    }
    if (!(payload.expectedFolders ?? []).every((folder) => expectedFolderMatchesLive(trackState.tracks, folder))) {
        return false;
    }
    if (payload.expectedTrackOrder && !trackOrderMatches(trackState.tracks, payload.expectedTrackOrder)) {
        return false;
    }
    const postMutationTrackIds = buildPostMutationTrackIds(trackState.tracks, payload);
    if (!canRestoreAllFolders(trackState, payload.restoreFolders ?? [], postMutationTrackIds)) {
        return false;
    }
    return replacementTracksValid(tracksById, payload.replacementTracks ?? [], postMutationTrackIds);
}

function resolveSelectedTrackAfterFolderRemoval(
    selectedTrackId: string | null,
    removeFolderIdSet: ReadonlySet<string>,
    payload: AutoOrganizePayload
): string | null {
    if (selectedTrackId === null || !removeFolderIdSet.has(selectedTrackId)) {
        return selectedTrackId;
    }
    const firstReparented = payload.expectedTracks?.find(
        (entry) => entry.parentId !== null && removeFolderIdSet.has(entry.parentId)
    );
    if (firstReparented) {
        return firstReparented.trackId;
    }
    return payload.replacementTracks?.[0]?.trackId ?? null;
}

function insertRestoredFolders(
    tracks: readonly Track[],
    restoreFolders: readonly AutoOrganizeFolderRestoreSnapshot[] | undefined
): Track[] {
    if (!restoreFolders || restoreFolders.length === 0) {
        return [...tracks];
    }
    let nextTracks = [...tracks];
    const restoreSorted = [...restoreFolders].sort((left, right) => left.index - right.index);
    for (const snapshot of restoreSorted) {
        const parsed = parseRestoreFolder(snapshot);
        if (!parsed) {
            continue;
        }
        const insertAt = Math.max(0, Math.min(snapshot.index, nextTracks.length));
        nextTracks = [...nextTracks.slice(0, insertAt), parsed, ...nextTracks.slice(insertAt)];
    }
    return nextTracks;
}

export function applyGuardedAutoOrganize(trackState: TrackStoreState, payload: AutoOrganizePayload): TrackStoreState {
    const removeFolderIdSet = new Set(payload.removeFolderIds ?? []);
    const survivingTracks = trackState.tracks.filter((track) => !removeFolderIdSet.has(track.id));
    const nextSelectedTrackId = resolveSelectedTrackAfterFolderRemoval(
        trackState.selectedTrackId,
        removeFolderIdSet,
        payload
    );
    let nextTracks = insertRestoredFolders(survivingTracks, payload.restoreFolders);

    const replacementById = new Map((payload.replacementTracks ?? []).map((entry) => [entry.trackId, entry] as const));
    nextTracks = nextTracks.map((track) => {
        const replacement = replacementById.get(track.id);
        if (!replacement) {
            return track;
        }
        return {
            ...track,
            name: replacement.name,
            color: replacement.color,
            parentId: replacement.parentId,
        };
    });

    if (payload.replacementTrackOrder) {
        nextTracks = reorderSubset(nextTracks, payload.replacementTrackOrder);
    }

    return {
        ...trackState,
        tracks: nextTracks,
        selectedTrackId: nextSelectedTrackId,
    };
}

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
        removeFolderIds.push(track.id);
        expectedFolders.push({
            folderId: track.id,
            name: track.name,
            color: track.color,
            parentId: track.parentId,
            childIds,
        });
        restoreFolders.push({
            folderId: track.id,
            index,
            trackJson: JSON.stringify(track),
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
