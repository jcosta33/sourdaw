import { projectStore } from '../../../stores/projectStore';
import { exportProjectFile } from '../fileIO/exportProjectFile';
import { pausedProjectDirectoryWrites } from '../helpers/pausedProjectDirectoryWrites';
import { unsavedClosedTakes } from '../helpers/unsavedClosedTakes';

import { type DirectoryCommitOutcome } from './commitProjectDirectory';
import { folderSaveFailureNotice } from './folderSaveFailureNotice';
import { pluginStateEditCount } from './pluginStateEditCount';

type ApplyLockedSnapshotResultInput = {
    folderOutcome: Exclude<DirectoryCommitOutcome, 'selection-cancelled'>;
    projectId: string;
    sessionIdentity: string;
    settledTakesAtSnapshot: number;
    everyPluginCaptured: boolean;
    pluginEditsAtCapture: number;
    explicitUserSave: boolean;
    canNotifyFailure: boolean;
    chooseFolder: () => Promise<boolean>;
};

/** Commit store dirty/take state and user notices once a locked project snapshot finishes persisting. */
export function applyLockedSnapshotResult({
    folderOutcome,
    projectId,
    sessionIdentity,
    settledTakesAtSnapshot,
    everyPluginCaptured,
    pluginEditsAtCapture,
    explicitUserSave,
    canNotifyFailure,
    chooseFolder,
}: ApplyLockedSnapshotResultInput): boolean {
    const latest = projectStore.value;
    if (!latest) {
        return false;
    }
    if (folderOutcome === 'bookmark-unreadable') {
        projectStore.set({ ...latest, dirty: true, identityPersistencePending: false });
        unsavedClosedTakes.markSavedThrough(settledTakesAtSnapshot);
        if (canNotifyFailure) {
            folderSaveFailureNotice.reportLinkUnreadable({
                projectId,
                sessionIdentity,
                explicitUserSave,
                chooseFolder,
                downloadCopy: exportProjectFile,
            });
        }
        return false;
    }

    const dirty = !everyPluginCaptured || pluginStateEditCount.read() !== pluginEditsAtCapture;
    projectStore.set({ ...latest, dirty, identityPersistencePending: false });
    unsavedClosedTakes.markSavedThrough(settledTakesAtSnapshot);

    if (folderOutcome === 'folder-writes-paused') {
        if (canNotifyFailure) {
            folderSaveFailureNotice.reportFolderWritesPaused({
                projectId,
                sessionIdentity,
                folderName: pausedProjectDirectoryWrites.getPausedFolderName(projectId),
                explicitUserSave,
                downloadCopy: exportProjectFile,
            });
        }
        return true;
    }

    folderSaveFailureNotice.clear(sessionIdentity);
    return true;
}
