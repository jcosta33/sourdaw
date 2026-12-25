import { blobToRandomAccessZipSource } from '#/infra/archive/readRandomAccessZip';
import { logger } from '#/infra/logger/appLogger';
import { getAudioContext } from '#/modules/AudioEngine/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { projectOriginalMediaPort } from '../../../ports/projectOriginalMediaPort';
import { readPortableProjectBundle } from '../../../repositories/project/portableProjectBundleReader';
import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { pickFiles } from '../../fileDialog';
import { collectProjectAllBufferIds } from '../helpers/collectProjectAllBufferIds';
import { collectProjectOriginalHashes } from '../helpers/collectProjectOriginalHashes';
import { isHydratableProjectData, type HydratableProjectData } from '../helpers/isHydratableProjectData';
import { runProjectLoadTransaction } from '../helpers/runProjectLoadTransaction';
import { pendingProjectReplacements } from '../pendingProjectReplacements';
import { owesSaveBeforeReplacement } from '../saveProject/owesSaveBeforeReplacement';
import { saveProjectBeforeReplacement } from '../saveProject/saveProjectBeforeReplacement';

import { applyImportedProjectData } from './applyImportedProjectData';

function validatePortableSnapshot(
    raw: unknown,
    manifestProjectId: string
): {
    data: HydratableProjectData;
    expectedBufferIds: readonly string[];
    expectedOriginalHashes: readonly string[];
} {
    if (!isHydratableProjectData(raw) || !raw.meta.projectId || raw.meta.projectId !== manifestProjectId) {
        throw new Error('Portable project snapshot identity does not match its manifest');
    }
    const allBufferIds = collectProjectAllBufferIds(raw);
    return {
        data: raw,
        expectedBufferIds: allBufferIds,
        expectedOriginalHashes: collectProjectOriginalHashes(raw),
    };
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
    // Cancel keeps the current project open.
    const outgoingProject = owesSaveBeforeReplacement() ? await saveProjectBeforeReplacement() : 'save-closed-takes';
    if (outgoingProject === 'stay' || !isStillChosen()) {
        return false;
    }

    const transaction = runProjectLoadTransaction();

    try {
        const file = paths[0];
        if (!file) {
            return false;
        }
        const audioContext = getAudioContext();
        const bundle = await readPortableProjectBundle(blobToRandomAccessZipSource(file), {
            createAudioBuffer: (numberOfChannels, length, sampleRate) =>
                audioContext.createBuffer(numberOfChannels, length, sampleRate),
            validateSnapshot: validatePortableSnapshot,
            shouldContinue: isStillChosen,
        });
        if (!isStillChosen()) {
            return false;
        }
        if (bundle.originalMedia.size > 0) {
            await projectOriginalMediaPort.restore(bundle.manifest.projectId, bundle.originalMedia, isStillChosen);
            if (!isStillChosen()) {
                return false;
            }
        }

        const imported = await applyImportedProjectData({
            data: bundle.data,
            decodedAudioBuffers: bundle.decodedAudioBuffers,
            decodedDurabilitySources: bundle.decodedDurabilitySources,
            decodedFreezeProjectIds: bundle.decodedFreezeProjectIds,
            outgoingProject,
            shouldProceed: isStillChosen,
            transaction,
        });
        if (!imported) {
            // A withdrawn import kept the open project, which is what the user chose.
            if (!isStillChosen()) {
                return false;
            }
            if (projectLoadFailureStore.value) {
                return false;
            }
            notifyUser('Invalid project file format', 'error');
            return false;
        }
        if (bundle.originalMedia.size > 0) {
            await projectOriginalMediaPort.activate(
                bundle.manifest.projectId,
                [...bundle.originalMedia.keys()],
                isStillChosen
            );
        }
        return true;
    } catch (error) {
        if (!isStillChosen()) {
            return false;
        }
        notifyUser('Failed to read project file', 'error');
        logger.error(new Error('Import error', { cause: error }));
        return false;
    }
}
