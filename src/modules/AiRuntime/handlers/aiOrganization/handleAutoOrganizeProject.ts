import {
    getTrackStoreState,
    groupTracks,
    renameTrack,
    setTrackColor,
    setTrackStoreState,
} from '#/modules/Arrangement/useCases';
import { createHandler } from '#/utils/createHandler';
import { type HandlerDescribeResult } from '#/utils/handlerContract';

import { type AutoOrganizeTrackStateSnapshot } from '../../events/aiRuntimeAppActions';

import {
    applyGuardedAutoOrganize,
    type AutoOrganizePayload,
    canApplyGuardedAutoOrganize,
    isGuardedAutoOrganizePayload,
    isValidGuardedAutoOrganizePayload,
} from './autoOrganizeProjectGuards';
import { captureAutoOrganizeBeforeSnapshot, populateAutoOrganizeHistoryActions } from './autoOrganizeProjectHistory';

type PendingAutoOrganizeDescribe = {
    result: HandlerDescribeResult;
    beforeTracksById: Map<string, AutoOrganizeTrackStateSnapshot>;
    beforeTrackOrder: string[];
};

const pendingDescribes = new WeakMap<object, PendingAutoOrganizeDescribe>();

function applyTrackUpdates(updates: AutoOrganizePayload['tracks']): string[] {
    const folderGroups = new Map<string, string[]>();
    for (const update of updates) {
        if (update.newName) {
            renameTrack(update.trackId, update.newName);
        }
        if (update.color) {
            setTrackColor(update.trackId, update.color);
        }
        if (update.folderName) {
            const group = folderGroups.get(update.folderName) ?? [];
            group.push(update.trackId);
            folderGroups.set(update.folderName, group);
        }
    }
    const createdFolderIds: string[] = [];
    for (const [folderName, trackIds] of folderGroups.entries()) {
        const folderId = groupTracks(trackIds, folderName);
        if (folderId) {
            createdFolderIds.push(folderId);
        }
    }
    return createdFolderIds;
}

export const handleAutoOrganizeProject = createHandler<'autoOrganizeProject'>({
    execute: (alpha) => {
        if (isGuardedAutoOrganizePayload(alpha.payload)) {
            const trackState = getTrackStoreState();
            if (!trackState || !canApplyGuardedAutoOrganize(trackState, alpha.payload)) {
                return { status: 'conflict' };
            }
            setTrackStoreState(applyGuardedAutoOrganize(trackState, alpha.payload));
            return { status: 'written' };
        }

        const trackState = getTrackStoreState();
        if (!trackState || alpha.payload.tracks.length === 0) {
            return { status: 'no-write' };
        }

        const createdFolderIds = applyTrackUpdates(alpha.payload.tracks);
        const pending = pendingDescribes.get(alpha);
        if (pending) {
            const afterState = getTrackStoreState();
            if (!afterState) {
                return { status: 'no-write' };
            }
            const changed = populateAutoOrganizeHistoryActions({
                result: pending.result,
                beforeTracksById: pending.beforeTracksById,
                beforeTrackOrder: pending.beforeTrackOrder,
                afterState,
                createdFolderIds,
            });
            if (!changed && trackState.tracks.length > 0) {
                return { status: 'no-write' };
            }
        }
        return { status: 'written' };
    },
    describe: (alpha) => {
        if (isGuardedAutoOrganizePayload(alpha.payload)) {
            return { label: 'Auto-Organize Project', inverseAction: null };
        }
        const trackState = getTrackStoreState();
        const result: HandlerDescribeResult = { label: 'Auto-Organize Project', inverseAction: null };
        if (trackState) {
            const snapshot = captureAutoOrganizeBeforeSnapshot(trackState);
            pendingDescribes.set(alpha, {
                result,
                beforeTracksById: snapshot.beforeTracksById,
                beforeTrackOrder: snapshot.beforeTrackOrder,
            });
        }
        return result;
    },
    validate: (action) =>
        !isGuardedAutoOrganizePayload(action.payload) ||
        canApplyGuardedAutoOrganize(getTrackStoreState(), action.payload),
    canReapplyAfterDivergence: (action) => isValidGuardedAutoOrganizePayload(action.payload),
    canReportConflict: true,
    undoable: true,
});
