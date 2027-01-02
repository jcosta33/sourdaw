import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { readNativeFile } from '../../../repositories/nativeFileDialog/readNativeFile';
import { runProjectLoadTransaction } from '../helpers/runProjectLoadTransaction';
import { pendingProjectReplacements } from '../pendingProjectReplacements';
import { settleOutgoingProject } from '../saveProject/settleOutgoingProject';

import { executeProjectImport } from './executeProjectImport';

/**
 * Validates, confirms replacement of any unsaved open project, and imports a
 * `.sourdaw` project file from a native path granted by the Electron shell.
 */
export async function importProjectFromPath(filePath: string): Promise<boolean> {
    if (!/\.sourdaw$/i.test(filePath)) {
        notifyUser('Invalid project file format', 'error');
        return false;
    }

    let file: File;
    try {
        file = await readNativeFile(filePath);
    } catch (error) {
        notifyUser('Failed to read project file', 'error');
        logger.error(new Error('Import error', { cause: error }));
        return false;
    }

    // Choosing the open project's Recent entry from here on withdraws the
    // import, whose transaction it cannot supersede.
    const isStillChosen = pendingProjectReplacements.capture();

    const outgoingProject = await settleOutgoingProject({ shouldContinue: isStillChosen });
    if (outgoingProject === 'stay' || !isStillChosen()) {
        return false;
    }

    const transaction = runProjectLoadTransaction();
    return executeProjectImport({ file, outgoingProject, isStillChosen, transaction });
}
