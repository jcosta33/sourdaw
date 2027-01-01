import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import {
    type FolderGroupTrackSnapshot,
    type TrackGroupMembershipSnapshot,
    type TrackParentMembershipSnapshot,
} from '../../events/arrangementTrackAppActions';
import { type Track } from '../../models/Track';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { ungroupTracks } from '../../useCases/toggleTrackState/ungroupTracks';

function captureGroupedMemberships(groupId: string): TrackGroupMembershipSnapshot[] {
    const tracks = getTrackStoreState()?.tracks ?? [];
    return tracks
        .filter((track) => track.groupId === groupId)
        .map((track) => ({ trackId: track.id, groupId: track.groupId }));
}

function captureFolderSnapshot(tracks: readonly Track[], folderId: string): FolderGroupTrackSnapshot | null {
    const index = tracks.findIndex((track) => track.id === folderId);
    if (index === -1) {
        return null;
    }
    const folder = tracks[index];
    if (!folder || folder.kind !== 'folder') {
        return null;
    }
    return {
        id: folder.id,
        name: folder.name,
        color: folder.color,
        parentId: folder.parentId,
        collapsed: folder.collapsed,
        hidden: folder.hidden,
        disabled: folder.disabled,
        height: folder.height,
        outputId: folder.outputId,
        notes: folder.notes,
        initialAlternativeId: folder.activeAlternativeId,
        index,
        muted: folder.muted,
        soloed: folder.soloed,
        gain: folder.gain,
        pan: folder.pan,
        soloSafe: folder.soloSafe,
        automationMode: folder.automationMode,
        vcaGroupId: folder.vcaGroupId,
        midiOutputTrackId: folder.midiOutputTrackId,
        followChordTrack: folder.followChordTrack,
        groupId: folder.groupId,
    };
}

function findDissolvableFolder(groupId: string): { folder: Track; snapshot: FolderGroupTrackSnapshot } | null {
    const tracks = getTrackStoreState()?.tracks ?? [];
    const folder = tracks.find((track) => track.id === groupId && track.kind === 'folder');
    if (!folder) {
        return null;
    }
    if (folder.devices.length > 0 || folder.clips.length > 0) {
        return null;
    }
    const hasIncomingRouting = tracks.some(
        (track) =>
            track.id !== folder.id &&
            (track.outputId === folder.id || track.sends.some((send) => send.busId === folder.id))
    );
    if (hasIncomingRouting) {
        return null;
    }
    const snapshot = captureFolderSnapshot(tracks, folder.id);
    return snapshot ? { folder, snapshot } : null;
}

function hasFolderWithId(groupId: string): boolean {
    const tracks = getTrackStoreState()?.tracks ?? [];
    return tracks.some((track) => track.id === groupId && track.kind === 'folder');
}

type UngroupTracksAction = Extract<AppAction, { type: 'ungroupTracks' }>;

function matchesExpectedParents(
    tracks: readonly Track[],
    groupId: string,
    expectedParents: readonly TrackParentMembershipSnapshot[]
): boolean {
    if (findDissolvableFolder(groupId) === null) {
        return false;
    }
    const expectedIds = new Set(expectedParents.map((entry) => entry.trackId));
    const liveDirectChildren = tracks.filter((track) => track.parentId === groupId);
    if (
        expectedIds.size !== expectedParents.length ||
        liveDirectChildren.length !== expectedParents.length ||
        liveDirectChildren.some((track) => !expectedIds.has(track.id))
    ) {
        return false;
    }
    return expectedParents.every(
        (entry) =>
            entry.parentId === groupId &&
            tracks.find((candidate) => candidate.id === entry.trackId)?.parentId === groupId
    );
}

function matchesExpectedMemberships(
    tracks: readonly Track[],
    groupId: string,
    expectedMemberships: readonly TrackGroupMembershipSnapshot[]
): boolean {
    const expectedIds = new Set(expectedMemberships.map((entry) => entry.trackId));
    const liveMemberships = tracks.filter((track) => track.groupId === groupId);
    if (
        expectedIds.size !== expectedMemberships.length ||
        liveMemberships.length !== expectedMemberships.length ||
        liveMemberships.some((track) => !expectedIds.has(track.id))
    ) {
        return false;
    }
    return expectedMemberships.every(
        (entry) =>
            entry.groupId === groupId && tracks.find((candidate) => candidate.id === entry.trackId)?.groupId === groupId
    );
}

function matchesUngroupPreconditions(action: UngroupTracksAction): boolean {
    const { groupId, expectedParents, expectedMemberships } = action.payload;
    if (expectedParents === undefined && expectedMemberships === undefined) {
        return true;
    }
    if (hasFolderWithId(groupId) && expectedParents === undefined) {
        return false;
    }
    const tracks = getTrackStoreState()?.tracks;
    if (!tracks) {
        return false;
    }
    if (expectedParents !== undefined && !matchesExpectedParents(tracks, groupId, expectedParents)) {
        return false;
    }
    if (expectedMemberships !== undefined && !matchesExpectedMemberships(tracks, groupId, expectedMemberships)) {
        return false;
    }
    return true;
}

export const handleUngroupTracks = createHandler<'ungroupTracks'>({
    canReportConflict: true,
    batchExecution: 'singleton',
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedParents !== undefined ||
        (action.payload.expectedMemberships !== undefined && action.payload.expectedMemberships.length > 0),
    validate: (action) => matchesUngroupPreconditions(action),
    execute: (action) => {
        if (!matchesUngroupPreconditions(action)) {
            return { status: 'conflict' };
        }
        const { groupId } = action.payload;
        if (hasFolderWithId(groupId)) {
            const dissolved = ungroupTracks(groupId);
            return { status: dissolved ? 'written' : 'no-write' };
        }
        const grouped = captureGroupedMemberships(groupId);
        if (grouped.length === 0) {
            return { status: 'no-write' };
        }
        ungroupTracks(groupId);
        return { status: 'written' };
    },
    describe: (action) => {
        const { groupId } = action.payload;
        if (hasFolderWithId(groupId)) {
            const dissolvable = findDissolvableFolder(groupId);
            if (!dissolvable) {
                return { label: 'Ungroup tracks', inverseAction: null };
            }
            const tracks = getTrackStoreState()?.tracks ?? [];
            const directChildren = tracks.filter((track) => track.parentId === dissolvable.folder.id);
            const groupedParents: TrackParentMembershipSnapshot[] = directChildren.map((track) => ({
                trackId: track.id,
                parentId: dissolvable.folder.id,
            }));
            const ungroupedParents: TrackParentMembershipSnapshot[] = directChildren.map((track) => ({
                trackId: track.id,
                parentId: dissolvable.folder.parentId,
            }));
            return {
                label: 'Ungroup tracks',
                inverseAction: {
                    type: 'restoreTrackGroupMemberships',
                    payload: {
                        expected: [],
                        replacement: [],
                        restoreFolder: dissolvable.snapshot,
                        expectedParents: ungroupedParents,
                        replacementParents: groupedParents,
                    },
                },
                redoAction: {
                    type: 'restoreTrackGroupMemberships',
                    payload: {
                        expected: [],
                        replacement: [],
                        removeFolderId: dissolvable.folder.id,
                        expectedParents: groupedParents,
                        replacementParents: ungroupedParents,
                    },
                },
            };
        }

        const grouped = captureGroupedMemberships(groupId);
        if (grouped.length === 0) {
            return { label: 'Ungroup tracks', inverseAction: null };
        }
        const ungrouped: TrackGroupMembershipSnapshot[] = grouped.map((membership) => ({
            trackId: membership.trackId,
            groupId: null,
        }));
        return {
            label: 'Ungroup tracks',
            inverseAction: {
                type: 'restoreTrackGroupMemberships',
                payload: { expected: ungrouped, replacement: grouped },
            },
            redoAction: {
                type: 'restoreTrackGroupMemberships',
                payload: { expected: grouped, replacement: ungrouped },
            },
        };
    },
    isNoop: (action) => {
        if (!matchesUngroupPreconditions(action)) {
            return false;
        }
        const { groupId } = action.payload;
        if (hasFolderWithId(groupId)) {
            return findDissolvableFolder(groupId) === null;
        }
        return captureGroupedMemberships(groupId).length === 0;
    },
    undoable: true,
});
