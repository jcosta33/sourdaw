import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { isCanonicalProjectId } from '../../models/ProjectData';
import { projectDirectoryBinding } from '../../repositories/project/projectDirectoryBinding';
import { projectLoadFailureStore } from '../../stores/projectLoadFailureStore';
import { addToRecentProjects } from '../recentProjects/addToRecentProjects';

import { getProjectSnapshotKey } from './getProjectSnapshotKey';
import { getNewerProjectVersionMessage } from './helpers/getNewerProjectVersionMessage';
import { isNewerProjectVersionError } from './helpers/isNewerProjectVersionError';
import { pausedProjectDirectoryWrites } from './helpers/pausedProjectDirectoryWrites';
import { runProjectLoadTransaction, type ProjectLoadTransaction } from './helpers/runProjectLoadTransaction';
import { loadProject } from './loadProject';
import { pendingProjectReplacements } from './pendingProjectReplacements';
import { prepareProjectDirectoryRead } from './projectDirectoryRead';
import { settleOutgoingProject } from './saveProject/settleOutgoingProject';

const { beginProjectDirectorySelection, bindProjectDirectoryRoot } = projectDirectoryBinding;

function notifyOpenProjectDirectoryError(): void {
    if (!projectLoadFailureStore.value) {
        notifyUser('Could not open the project folder.', 'error');
    }
}

function notifyNewerProjectDirectoryError(): void {
    if (!projectLoadFailureStore.value) {
        notifyUser(getNewerProjectVersionMessage(), 'error');
    }
}

function handleOpenDirectoryError(error: unknown): false {
    if (error instanceof DOMException && error.name === 'AbortError') {
        return false;
    }
    if (isNewerProjectVersionError(error)) {
        logger.warn('Refused newer project folder version', error);
        notifyNewerProjectDirectoryError();
        return false;
    }
    logger.error(new Error('Project folder could not be opened', { cause: error }));
    notifyOpenProjectDirectoryError();
    return false;
}

async function rememberOpenedProjectDirectory(
    directory: { projectId: string; projectName: string; createdAt: number },
    root: FileSystemDirectoryHandle
): Promise<void> {
    const recentKey = getProjectSnapshotKey(directory.createdAt);
    try {
        await bindProjectDirectoryRoot(directory.projectId, root, recentKey);
        pausedProjectDirectoryWrites.resume(directory.projectId);
        addToRecentProjects(directory.projectName, recentKey, directory.projectId);
    } catch (error) {
        logger.warn('Opened project folder could not be remembered:', error);
        notifyUser('Project opened, but this browser could not remember its folder.', 'warning');
    }
}

/** Open a saved project folder through the same validated CRDT authority path as Recent and boot. */
export async function openProjectDirectoryFromPicker(): Promise<boolean> {
    let selection: Promise<FileSystemDirectoryHandle>;
    try {
        selection = beginProjectDirectorySelection();
        void selection.catch(() => undefined);
    } catch (error) {
        notifyUser('Project folder selection is unavailable.', 'error');
        logger.error(new Error('Project folder selection failed', { cause: error }));
        return false;
    }
    const isStillChosen = pendingProjectReplacements.capture();
    let transaction: ProjectLoadTransaction | undefined;
    try {
        // Nothing is asked or saved until a folder is chosen: cancelling the
        // picker leaves the session alone, and no dialog competes with it.
        const root = await selection;
        if (!isStillChosen()) {
            return false;
        }
        // Before any question, so nobody agrees to lose work for a folder that cannot open.
        if (!isCanonicalProjectId(root.name)) {
            throw new Error('Choose the project folder inside the projects directory');
        }
        const outgoingProject = await settleOutgoingProject({ shouldContinue: isStillChosen });
        if (outgoingProject === 'stay' || !isStillChosen()) {
            return false;
        }
        const localTransaction = runProjectLoadTransaction();
        transaction = localTransaction;
        const binding = { projectId: root.name, recentKey: '', root };
        const directory = await prepareProjectDirectoryRead(
            binding,
            () => localTransaction.canActivate() && isStillChosen()
        );
        if (!isStillChosen()) {
            localTransaction.abandon();
            return false;
        }
        transaction = undefined;
        const loaded = await loadProject({
            directory,
            transaction: localTransaction,
            explicit: true,
            outgoingProject,
            shouldProceed: isStillChosen,
        });
        if (!loaded) {
            return false;
        }
        await rememberOpenedProjectDirectory(directory, root);
        return true;
    } catch (error) {
        transaction?.abandon();
        return handleOpenDirectoryError(error);
    }
}
