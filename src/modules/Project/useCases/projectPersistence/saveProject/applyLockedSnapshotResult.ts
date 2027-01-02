import { logger } from '#/infra/logger/appLogger';

import { projectStore } from '../../../stores/projectStore';
import { exportProjectFile } from '../fileIO/exportProjectFile';
import { pausedProjectDirectoryWrites } from '../helpers/pausedProjectDirectoryWrites';
import { unsavedClosedTakes } from '../helpers/unsavedClosedTakes';

import { type DirectoryCommitOutcome } from './commitProjectDirectory';
import { folderSaveFailureNotice, type ProjectFolderSaveError } from './folderSaveFailureNotice';
import { pluginStateEditCount } from './pluginStateEditCount';

export type LockedSnapshotFolderResult =
    | { status: Exclude<DirectoryCommitOutcome, 'selection-cancelled'> }
    | { status: 'write-failed'; error: ProjectFolderSaveError };

type ApplyLockedSnapshotResultInput = {
    folderResult: LockedSnapshotFolderResult;
    projectId: string;
    sessionIdentity: string;
    settledTakesAtSnapshot: number;
    everyPluginCaptured: boolean;
    pluginEditsAtCapture: number;
    explicitUserSave: boolean;
    canNotifyFailure: boolean;
    retrySave: () => Promise<boolean>;
    chooseFolder: () => Promise<boolean>;
};

/** Commit store dirty/take state and user notices once a locked project snapshot finishes persisting. */
export function applyLockedSnapshotResult({
    folderResult,
    projectId,
    sessionIdentity,
    settledTakesAtSnapshot,
    everyPluginCaptured,
    pluginEditsAtCapture,
    explicitUserSave,
    canNotifyFailure,
    retrySave,
    chooseFolder,
}: ApplyLockedSnapshotResultInput): boolean {
    const latest = projectStore.value;
    if (!latest) {
        return false;
    }
    if (folderResult.status === 'bookmark-unreadable') {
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
    if (folderResult.status === 'write-failed') {
        logger.warn('[saveProject] Project folder persistence failed:', folderResult.error.cause ?? folderResult.error);
        projectStore.set({ ...latest, dirty: true, identityPersistencePending: false });
        unsavedClosedTakes.markSavedThrough(settledTakesAtSnapshot);
        if (canNotifyFailure) {
            folderSaveFailureNotice.reportWriteFailure({
                projectId,
                sessionIdentity,
                folderName: folderResult.error.folderName,
                reason: folderResult.error.reason,
                explicitUserSave,
                retrySave,
                chooseAnotherFolder: chooseFolder,
                downloadCopy: exportProjectFile,
            });
        }
        return false;
    }

    const dirty = !everyPluginCaptured || pluginStateEditCount.read() !== pluginEditsAtCapture;
    projectStore.set({ ...latest, dirty, identityPersistencePending: false });
    unsavedClosedTakes.markSavedThrough(settledTakesAtSnapshot);

    if (folderResult.status === 'folder-writes-paused') {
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
