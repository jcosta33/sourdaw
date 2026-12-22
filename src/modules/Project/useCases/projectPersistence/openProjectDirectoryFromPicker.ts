import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { isCanonicalProjectId } from '../../models/ProjectData';
import { projectDirectoryBinding } from '../../repositories/project/projectDirectoryBinding';
import { projectLoadFailureStore } from '../../stores/projectLoadFailureStore';
import { addToRecentProjects } from '../recentProjects/addToRecentProjects';

import { getProjectSnapshotKey } from './getProjectSnapshotKey';
import { runProjectLoadTransaction } from './helpers/runProjectLoadTransaction';
import { loadProject } from './loadProject';
import { pendingProjectReplacements } from './pendingProjectReplacements';
import { prepareProjectDirectoryRead } from './projectDirectoryRead';
import { confirmBranchLoss } from './saveProject/confirmBranchLoss';
import { owesSaveBeforeReplacement } from './saveProject/owesSaveBeforeReplacement';
import { saveProjectBeforeReplacement } from './saveProject/saveProjectBeforeReplacement';

const { beginProjectDirectorySelection, bindProjectDirectoryRoot } = projectDirectoryBinding;

function notifyOpenProjectDirectoryError(): void {
    if (!projectLoadFailureStore.value) {
        notifyUser('Could not open the project folder.', 'error');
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
        // Every value of the disposition is truthy, `'stay'` included, so only an
        // explicit comparison can honor Cancel in either leave dialog.
        let outgoingProject: Awaited<ReturnType<typeof saveProjectBeforeReplacement>> = 'save-closed-takes';
        if (owesSaveBeforeReplacement()) {
            outgoingProject = await saveProjectBeforeReplacement();
        } else if ((await confirmBranchLoss({ shouldContinue: isStillChosen })) === 'stay') {
            return false;
        }
        if (outgoingProject === 'stay' || !isStillChosen()) {
            return false;
        }
        const transaction = runProjectLoadTransaction();
        const binding = { projectId: root.name, recentKey: '', root };
        const directory = await prepareProjectDirectoryRead(
            binding,
            () => transaction.canActivate() && isStillChosen()
        );
        if (!isStillChosen()) {
            return false;
        }
        const loaded = await loadProject({
            directory,
            transaction,
            explicit: true,
            outgoingProject,
            shouldProceed: isStillChosen,
        });
        if (!loaded) {
            return false;
        }
        const recentKey = getProjectSnapshotKey(directory.createdAt);
        try {
            await bindProjectDirectoryRoot(directory.projectId, root, recentKey);
            addToRecentProjects(directory.projectName, recentKey);
        } catch (error) {
            logger.warn('Opened project folder could not be remembered:', error);
            notifyUser('Project opened, but this browser could not remember its folder.', 'warning');
        }
        return true;
    } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') {
            return false;
        }
        logger.error(new Error('Project folder could not be opened', { cause: error }));
        notifyOpenProjectDirectoryError();
        return false;
    }
}
