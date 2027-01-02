import { pickFiles } from '../../fileDialog';
import { runProjectLoadTransaction } from '../helpers/runProjectLoadTransaction';
import { pendingProjectReplacements } from '../pendingProjectReplacements';
import { settleOutgoingProject } from '../saveProject/settleOutgoingProject';

import { executeProjectImport } from './executeProjectImport';

export async function pickAndImportProjectFile(): Promise<boolean> {
    const paths = await pickFiles({
        multiple: false,
        filters: [{ name: 'Sourdaw Project', extensions: ['sourdaw'] }],
    });

    if (!paths || paths.length === 0) {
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
    const file = paths[0];
    if (!file) {
        transaction.abandon();
        return false;
    }
    return executeProjectImport({ file, outgoingProject, isStillChosen, transaction });
}
