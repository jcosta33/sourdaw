import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { projectOriginalMediaPort } from '../../../ports/projectOriginalMediaPort';
import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { pickFiles } from '../../fileDialog';
import { collectProjectOriginalHashes } from '../helpers/collectProjectOriginalHashes';
import { isHydratableProjectData } from '../helpers/isHydratableProjectData';
import { normalizeLegacyProjectData } from '../helpers/normalizeLegacyProjectData';
import { runProjectLoadTransaction } from '../helpers/runProjectLoadTransaction';
import { pendingProjectReplacements } from '../pendingProjectReplacements';
import { confirmBranchLoss } from '../saveProject/confirmBranchLoss';
import { owesSaveBeforeReplacement } from '../saveProject/owesSaveBeforeReplacement';
import { saveProjectBeforeReplacement } from '../saveProject/saveProjectBeforeReplacement';

import { applyImportedProjectData } from './applyImportedProjectData';
import { readProjectOriginalMediaArchive } from './readProjectOriginalMediaArchive';

function requireMatchingArchiveProjectId(
    data: unknown,
    archive: NonNullable<ReturnType<typeof readProjectOriginalMediaArchive>>
): string {
    if (!isHydratableProjectData(data) || !data.meta.projectId) {
        throw new Error('Project archive has no stable identity');
    }
    const expected = new Set(collectProjectOriginalHashes(data));
    const described = new Set([...archive.media.keys(), ...archive.unavailable]);
    if (expected.size !== described.size || [...expected].some((hash) => !described.has(hash))) {
        throw new Error('Project archive originals differ from its clip references');
    }
    return data.meta.projectId;
}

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

    // Pre-save the open project before the import replaces it — otherwise
    // unsaved edits since the last save are silently lost (audit #568 F3). A
    // failed save, or one that resolved with the project still dirty (a plugin
    // capture rejected before commit), asks whether to leave without saving;
    // Cancel keeps the current project open. A project that owes no save (none
    // open, still loading, or failed to load) is still asked about its other
    // branches.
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

    try {
        const file = paths[0];
        if (!file) {
            return false;
        }
        const content = await file.text();
        if (!isStillChosen()) {
            return false;
        }
        const data: unknown = JSON.parse(content);
        const archive = readProjectOriginalMediaArchive(data);
        // Normalize once: a legacy file mints its project identity here, and the archive restore and
        // the committed replacement must own originals under the same identity.
        const normalized = normalizeLegacyProjectData(data);
        if (archive) {
            const projectId = requireMatchingArchiveProjectId(normalized, archive);
            await projectOriginalMediaPort.restore(projectId, archive.media, isStillChosen);
            if (!isStillChosen()) {
                return false;
            }
        }

        const imported = await applyImportedProjectData({
            data: normalized,
            outgoingProject,
            shouldProceed: isStillChosen,
            transaction,
        });
        if (!imported) {
            // A withdrawn import kept the open project, which is what the user chose.
            if (!isStillChosen()) {
                return false;
            }
            // `applyImportedProjectData` returns false for "the file was not
            // usable", for "a newer load superseded this one", and for "the
            // open destroyed the previous session and then failed". Only the
            // first is the file's fault, and only the first is worth retrying.
            // The last one has already told the user what happened and put a
            // failure surface on screen; blaming their file on top of that
            // sends them back to the picker while their session is gone.
            if (projectLoadFailureStore.value) {
                return false;
            }
            notifyUser('Invalid project file format', 'error');
            return false;
        }
        if (archive && isHydratableProjectData(normalized) && normalized.meta.projectId) {
            await projectOriginalMediaPort.activate(
                normalized.meta.projectId,
                [...archive.media.keys()],
                isStillChosen
            );
        }
        return true;
    } catch (error) {
        notifyUser('Failed to read project file', 'error');
        logger.error(new Error('Import error', { cause: error }));
        return false;
    }
}
