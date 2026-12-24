import { createHandler } from '#/utils/createHandler';

import {
    type FolderGroupTrackSnapshot,
    type TrackGroupMembershipSnapshot,
    type TrackParentMembershipSnapshot,
} from '../../events/arrangementTrackAppActions';
import { createTrack, type Track } from '../../models/Track';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { setTrackStoreState } from '../../useCases/setTrackStoreState';

// Grouping is collaboration-live: another editor (or a later macro step by the same
// user) can regroup a track between `describe()` capturing the prior map and this
// handler applying it. Every named track must still hold the value it held at capture
// time, or the whole restore is refused rather than partially applied.
function membershipsMatch(memberships: readonly TrackGroupMembershipSnapshot[]): boolean {
    const tracks = getTrackStoreState()?.tracks;
    if (!tracks) {
        return false;
    }
    return memberships.every((membership) => {
        const track = tracks.find((candidate) => candidate.id === membership.trackId);
        return track !== undefined && track.groupId === membership.groupId;
    });
}

function parentsMatch(tracks: readonly Track[], parents: readonly TrackParentMembershipSnapshot[]): boolean {
    return parents.every((entry) => {
        const track = tracks.find((candidate) => candidate.id === entry.trackId);
        return track !== undefined && track.parentId === entry.parentId;
    });
}

function hasIncomingRoutingReferences(tracks: readonly Track[], folderId: string): boolean {
    return tracks.some(
        (track) =>
            track.id !== folderId &&
            (track.outputId === folderId || track.sends.some((send) => send.busId === folderId))
    );
}

function canRemoveFolder(
    tracks: readonly Track[],
    folderId: string,
    expectedParents: readonly TrackParentMembershipSnapshot[] | undefined
): boolean {
    const folder = tracks.find((track) => track.id === folderId);
    if (!folder || folder.kind !== 'folder') {
        return false;
    }
    if (folder.devices.length > 0 || folder.clips.length > 0) {
        return false;
    }
    if (hasIncomingRoutingReferences(tracks, folderId)) {
        return false;
    }
    const expectedChildIds = new Set((expectedParents ?? []).map((entry) => entry.trackId));
    return tracks.every((track) => track.parentId !== folderId || expectedChildIds.has(track.id));
}

function canRestoreFolder(tracks: readonly Track[], snapshot: FolderGroupTrackSnapshot): boolean {
    if (tracks.some((track) => track.id === snapshot.id)) {
        return false;
    }
    if (snapshot.parentId !== null && !tracks.some((track) => track.id === snapshot.parentId)) {
        return false;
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

function buildRestoredFolderMixState(
    base: Track,
    snapshot: FolderGroupTrackSnapshot
): Pick<
    Track,
    | 'muted'
    | 'soloed'
    | 'gain'
    | 'pan'
    | 'soloSafe'
    | 'automationMode'
    | 'vcaGroupId'
    | 'midiOutputTrackId'
    | 'followChordTrack'
    | 'groupId'
> {
    return {
        muted: snapshot.muted ?? base.muted,
        soloed: snapshot.soloed ?? base.soloed,
        gain: snapshot.gain ?? base.gain,
        pan: snapshot.pan ?? base.pan,
        soloSafe: snapshot.soloSafe ?? base.soloSafe,
        automationMode: snapshot.automationMode ?? base.automationMode,
        vcaGroupId: snapshot.vcaGroupId ?? base.vcaGroupId,
        midiOutputTrackId: snapshot.midiOutputTrackId ?? base.midiOutputTrackId,
        followChordTrack: snapshot.followChordTrack ?? base.followChordTrack,
        groupId: snapshot.groupId ?? base.groupId,
    };
}

function buildRestoredFolder(snapshot: FolderGroupTrackSnapshot): Track {
    const base = createTrack({
        id: snapshot.id,
        name: snapshot.name,
        kind: 'folder',
        color: snapshot.color,
        parentId: snapshot.parentId ?? undefined,
        outputId: snapshot.outputId,
        initialAlternativeId: snapshot.initialAlternativeId,
    });
    return {
        ...base,
        parentId: snapshot.parentId,
        collapsed: snapshot.collapsed,
        hidden: snapshot.hidden,
        disabled: snapshot.disabled,
        height: snapshot.height,
        outputId: snapshot.outputId,
        notes: snapshot.notes,
        ...buildRestoredFolderMixState(base, snapshot),
    };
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

function hasFolderGroupFields(payload: {
    expectedParents?: readonly TrackParentMembershipSnapshot[];
    replacementParents?: readonly TrackParentMembershipSnapshot[];
    removeFolderId?: string;
    restoreFolder?: FolderGroupTrackSnapshot;
    expectedTrackOrder?: readonly string[];
    replacementTrackOrder?: readonly string[];
}): boolean {
    return (
        payload.expectedParents !== undefined ||
        payload.replacementParents !== undefined ||
        payload.removeFolderId !== undefined ||
        payload.restoreFolder !== undefined ||
        payload.expectedTrackOrder !== undefined ||
        payload.replacementTrackOrder !== undefined
    );
}

type RestoreGroupPayload = {
    readonly expected: readonly TrackGroupMembershipSnapshot[];
    readonly replacement: readonly TrackGroupMembershipSnapshot[];
    readonly expectedParents?: readonly TrackParentMembershipSnapshot[];
    readonly replacementParents?: readonly TrackParentMembershipSnapshot[];
    readonly removeFolderId?: string;
    readonly restoreFolder?: FolderGroupTrackSnapshot;
    readonly expectedTrackOrder?: readonly string[];
    readonly replacementTrackOrder?: readonly string[];
};

type TrackStoreStateValue = NonNullable<ReturnType<typeof getTrackStoreState>>;

function hasDanglingReplacementParent(tracks: readonly Track[], payload: RestoreGroupPayload): boolean {
    const { replacementParents, removeFolderId, restoreFolder } = payload;
    if (!replacementParents) {
        return false;
    }
    const postMutationTrackIds = new Set(tracks.map((track) => track.id));
    if (removeFolderId !== undefined) {
        postMutationTrackIds.delete(removeFolderId);
    }
    if (restoreFolder) {
        postMutationTrackIds.add(restoreFolder.id);
    }
    return replacementParents.some((entry) => entry.parentId !== null && !postMutationTrackIds.has(entry.parentId));
}

function allTrackIdsCovered(
    replacements: readonly { readonly trackId: string }[],
    expected: readonly { readonly trackId: string }[] | undefined
): boolean {
    if (replacements.length === 0) {
        return true;
    }
    const expectedIds = new Set((expected ?? []).map((entry) => entry.trackId));
    return replacements.every((entry) => expectedIds.has(entry.trackId));
}

function hasCoveredTrackOrder(payload: RestoreGroupPayload): boolean {
    const { expectedTrackOrder, replacementTrackOrder, restoreFolder } = payload;
    if (!replacementTrackOrder || replacementTrackOrder.length === 0) {
        return true;
    }
    if (!expectedTrackOrder || expectedTrackOrder.length === 0) {
        return false;
    }
    const allowedIds = new Set(expectedTrackOrder);
    if (restoreFolder) {
        allowedIds.add(restoreFolder.id);
    }
    return replacementTrackOrder.every((id) => allowedIds.has(id));
}

function hasAnyGroupGuard(payload: RestoreGroupPayload): boolean {
    return (
        payload.expected.length > 0 ||
        (payload.expectedParents !== undefined && payload.expectedParents.length > 0) ||
        (payload.expectedTrackOrder !== undefined && payload.expectedTrackOrder.length > 0) ||
        payload.removeFolderId !== undefined ||
        payload.restoreFolder !== undefined
    );
}

function hasCoveredReplacements(payload: RestoreGroupPayload): boolean {
    return (
        allTrackIdsCovered(payload.replacement, payload.expected) &&
        allTrackIdsCovered(payload.replacementParents ?? [], payload.expectedParents)
    );
}

function hasRestoreConflict(state: TrackStoreStateValue, payload: RestoreGroupPayload): boolean {
    const { expected, expectedParents, removeFolderId, restoreFolder } = payload;
    if (!hasCoveredReplacements(payload)) {
        return true;
    }
    if (expected.length > 0 && !membershipsMatch(expected)) {
        return true;
    }
    if (expectedParents && !parentsMatch(state.tracks, expectedParents)) {
        return true;
    }
    if (payload.expectedTrackOrder && !trackOrderMatches(state.tracks, payload.expectedTrackOrder)) {
        return true;
    }
    if (removeFolderId !== undefined && !canRemoveFolder(state.tracks, removeFolderId, expectedParents)) {
        return true;
    }
    if (restoreFolder && !canRestoreFolder(state.tracks, restoreFolder)) {
        return true;
    }
    return hasDanglingReplacementParent(state.tracks, payload);
}

function applyRestoreState(state: TrackStoreStateValue, payload: RestoreGroupPayload): TrackStoreStateValue {
    const { replacement, replacementParents, removeFolderId, restoreFolder, replacementTrackOrder } = payload;
    let nextTracks = [...state.tracks];
    let nextSelectedTrackId = state.selectedTrackId;

    if (removeFolderId !== undefined) {
        const firstReparented = replacementParents?.[0]?.trackId ?? null;
        nextTracks = nextTracks.filter((track) => track.id !== removeFolderId);
        if (nextSelectedTrackId === removeFolderId) {
            nextSelectedTrackId = firstReparented;
        }
    }

    if (restoreFolder) {
        const restored = buildRestoredFolder(restoreFolder);
        const insertAt = Math.max(0, Math.min(restoreFolder.index, nextTracks.length));
        nextTracks = [...nextTracks.slice(0, insertAt), restored, ...nextTracks.slice(insertAt)];
    }

    const replacementGroupByTrackId = new Map(
        replacement.map((membership) => [membership.trackId, membership] as const)
    );
    const replacementParentByTrackId = new Map(
        (replacementParents ?? []).map((entry) => [entry.trackId, entry] as const)
    );

    nextTracks = nextTracks.map((track) => {
        const nextGroup = replacementGroupByTrackId.get(track.id);
        const nextParent = replacementParentByTrackId.get(track.id);
        if (nextGroup && nextParent) {
            return { ...track, groupId: nextGroup.groupId, parentId: nextParent.parentId };
        }
        if (nextGroup) {
            return { ...track, groupId: nextGroup.groupId };
        }
        if (nextParent) {
            return { ...track, parentId: nextParent.parentId };
        }
        return track;
    });

    if (replacementTrackOrder) {
        nextTracks = reorderSubset(nextTracks, replacementTrackOrder);
    }

    return {
        ...state,
        tracks: nextTracks,
        selectedTrackId: nextSelectedTrackId,
    };
}

function folderGroupMatchesState(tracks: readonly Track[], payload: RestoreGroupPayload): boolean {
    const { replacement, replacementParents, removeFolderId, restoreFolder, replacementTrackOrder } = payload;
    if (replacement.length > 0 && !membershipsMatch(replacement)) {
        return false;
    }
    if (removeFolderId !== undefined && tracks.some((track) => track.id === removeFolderId)) {
        return false;
    }
    if (restoreFolder && !tracks.some((track) => track.id === restoreFolder.id)) {
        return false;
    }
    if (replacementParents && !parentsMatch(tracks, replacementParents)) {
        return false;
    }
    if (replacementTrackOrder && !trackOrderMatches(tracks, replacementTrackOrder)) {
        return false;
    }
    return true;
}

export const handleRestoreTrackGroupMemberships = createHandler<'restoreTrackGroupMemberships'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        hasAnyGroupGuard(action.payload) &&
        allTrackIdsCovered(action.payload.replacement, action.payload.expected) &&
        allTrackIdsCovered(action.payload.replacementParents ?? [], action.payload.expectedParents) &&
        hasCoveredTrackOrder(action.payload),
    validate: (action) => {
        const state = getTrackStoreState();
        return state !== null && !hasRestoreConflict(state, action.payload);
    },
    execute: (action) => {
        const state = getTrackStoreState();
        if (!state || hasRestoreConflict(state, action.payload)) {
            return { status: 'conflict' };
        }
        setTrackStoreState(applyRestoreState(state, action.payload));
        return { status: 'written' };
    },
    describe: () => ({ label: 'Restore track group memberships', inverseAction: null }),
    isNoop: (action) => {
        const state = getTrackStoreState();
        if (!state || hasRestoreConflict(state, action.payload)) {
            return false;
        }
        if (!hasFolderGroupFields(action.payload)) {
            return membershipsMatch(action.payload.replacement);
        }
        return folderGroupMatchesState(state.tracks, action.payload);
    },
    undoable: false,
});
