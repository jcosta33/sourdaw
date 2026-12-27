import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import {
    type FolderGroupTrackSnapshot,
    type TrackParentMembershipSnapshot,
} from '../../events/arrangementTrackAppActions';
import { type Track } from '../../models/Track';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { groupTracks } from '../../useCases/toggleTrackState/groupTracks';

import { pinCreationIdentity } from './pinTrackCreationInputs';

type MutableDescribeResult = {
    label: string;
    inverseAction: AppAction | null;
    redoAction?: AppAction;
};

type PendingGroupContext = {
    result: MutableDescribeResult;
    previousParents: TrackParentMembershipSnapshot[];
    previousTrackOrder: string[];
    identity: { color: string; initialAlternativeId: string };
};

const pendingGroupContexts = new WeakMap<object, PendingGroupContext>();

function hasAncestorInSet(track: Track, targetIds: ReadonlySet<string>, byId: ReadonlyMap<string, Track>): boolean {
    const visited = new Set<string>([track.id]);
    let currentParentId = track.parentId;
    while (currentParentId !== null) {
        if (visited.has(currentParentId)) {
            return false;
        }
        if (targetIds.has(currentParentId)) {
            return true;
        }
        visited.add(currentParentId);
        currentParentId = byId.get(currentParentId)?.parentId ?? null;
    }
    return false;
}

function captureTopLevelTargets(trackIds: readonly string[]): Track[] | null {
    const tracks = getTrackStoreState()?.tracks;
    if (!tracks) {
        return null;
    }
    const byId = new Map(tracks.map((track) => [track.id, track] as const));
    const requestedIds = new Set(trackIds);
    const eligible = tracks.filter((track) => requestedIds.has(track.id) && track.kind !== 'master');
    const eligibleIds = new Set(eligible.map((track) => track.id));
    const topLevel = eligible.filter((track) => !hasAncestorInSet(track, eligibleIds, byId));
    return topLevel.length > 0 ? topLevel : null;
}

function captureFolderSnapshot(tracks: readonly Track[], folderId: string): FolderGroupTrackSnapshot | null {
    const index = tracks.findIndex((track) => track.id === folderId);
    if (index === -1) {
        return null;
    }
    const folder = tracks[index];
    if (!folder) {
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

type GroupTracksAction = Extract<AppAction, { type: 'groupTracks' }>;

function matchesGroupTracksPreconditions(action: GroupTracksAction): boolean {
    const { folderTrackId, expectedParents } = action.payload;
    if (folderTrackId === undefined && expectedParents === undefined) {
        return true;
    }
    const tracks = getTrackStoreState()?.tracks;
    if (!tracks) {
        return false;
    }
    if (folderTrackId !== undefined && tracks.some((track) => track.id === folderTrackId)) {
        return false;
    }
    if (expectedParents !== undefined) {
        const topLevelTargets = captureTopLevelTargets(action.payload.trackIds);
        if (topLevelTargets === null) {
            return false;
        }
        const expectedIds = new Set(expectedParents.map((entry) => entry.trackId));
        if (
            expectedIds.size !== expectedParents.length ||
            topLevelTargets.length !== expectedParents.length ||
            topLevelTargets.some((track) => !expectedIds.has(track.id))
        ) {
            return false;
        }
        return expectedParents.every((entry) => {
            const track = tracks.find((candidate) => candidate.id === entry.trackId);
            return track !== undefined && track.parentId === entry.parentId;
        });
    }
    return true;
}

export const handleGroupTracks = createHandler<'groupTracks'>({
    canReportConflict: true,
    batchExecution: 'singleton',
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedParents !== undefined && action.payload.expectedParents.length > 0,
    validate: (action) => matchesGroupTracksPreconditions(action),
    execute: (action) => {
        if (!matchesGroupTracksPreconditions(action)) {
            pendingGroupContexts.delete(action);
            return { status: 'conflict' };
        }
        const pending = pendingGroupContexts.get(action);
        const identity = pending?.identity ?? pinCreationIdentity({});
        const folderId = groupTracks(
            action.payload.trackIds,
            action.payload.name,
            action.payload.folderTrackId,
            identity
        );
        if (!folderId) {
            pendingGroupContexts.delete(action);
            return { status: 'no-write' };
        }

        if (pending) {
            const tracks = getTrackStoreState()?.tracks ?? [];
            const folderSnapshot = captureFolderSnapshot(tracks, folderId);
            if (folderSnapshot) {
                const settledParents: TrackParentMembershipSnapshot[] = pending.previousParents.map((entry) => ({
                    trackId: entry.trackId,
                    parentId: tracks.find((track) => track.id === entry.trackId)?.parentId ?? folderId,
                }));
                const settledTrackOrder = tracks.map((track) => track.id);
                pending.result.inverseAction = {
                    type: 'restoreTrackGroupMemberships',
                    payload: {
                        expected: [],
                        replacement: [],
                        removeFolderId: folderId,
                        expectedParents: settledParents,
                        replacementParents: pending.previousParents,
                        expectedTrackOrder: settledTrackOrder,
                        replacementTrackOrder: pending.previousTrackOrder,
                    },
                };
                pending.result.redoAction = {
                    type: 'restoreTrackGroupMemberships',
                    payload: {
                        expected: [],
                        replacement: [],
                        restoreFolder: folderSnapshot,
                        expectedParents: pending.previousParents,
                        replacementParents: settledParents,
                        expectedTrackOrder: pending.previousTrackOrder,
                        replacementTrackOrder: settledTrackOrder,
                    },
                };
            }
        }
        return { status: 'written' };
    },
    describe: (action) => {
        const topLevelTargets = captureTopLevelTargets(action.payload.trackIds);
        const label = `Group tracks: "${action.payload.name}"`;
        if (!topLevelTargets) {
            return { label, inverseAction: null };
        }
        const tracks = getTrackStoreState()?.tracks ?? [];
        const previousParents: TrackParentMembershipSnapshot[] = topLevelTargets.map((track) => ({
            trackId: track.id,
            parentId: track.parentId,
        }));
        const previousTrackOrder = tracks.map((track) => track.id);
        const identity = pinCreationIdentity({});
        const result: MutableDescribeResult = { label, inverseAction: null };
        pendingGroupContexts.set(action, {
            result,
            previousParents,
            previousTrackOrder,
            identity,
        });
        return result;
    },
    isNoop: (action) => {
        if (!matchesGroupTracksPreconditions(action)) {
            return false;
        }
        return captureTopLevelTargets(action.payload.trackIds) === null;
    },
    undoable: true,
});
