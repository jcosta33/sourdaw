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

function notifyUnresolvedReferences(unresolvedAudioCount: number, unresolvedOriginalCount: number): void {
    const parts: string[] = [];
    if (unresolvedAudioCount > 0) {
        parts.push(`${String(unresolvedAudioCount)} external audio reference(s)`);
    }
    if (unresolvedOriginalCount > 0) {
        parts.push(`${String(unresolvedOriginalCount)} external original media reference(s)`);
    }
    if (parts.length > 0) {
        notifyUser(
            `Project imported with unresolved ${parts.join(' and ')}. Those assets remain unhydrated until relocated.`,
            'warning'
        );
    }
}

async function activateImportedOriginals(
    projectId: string,
    hashes: string[],
    isStillChosen: () => boolean
): Promise<void> {
    if (hashes.length === 0) {
        return;
    }
    try {
        await projectOriginalMediaPort.activate(projectId, hashes, isStillChosen);
    } catch (error) {
        logger.warn('[pickAndImportProjectFile] Post-commit original media activation failed', {
            projectId,
            error,
        });
        notifyUser(
            'Project imported, but activating imported original media failed. Originals may need recovery on next save.',
            'warning'
        );
    }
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
    let applied = false;

    try {
        const file = paths[0];
        if (!file) {
            transaction.abandon();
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
            transaction.abandon();
            return false;
        }
        if (bundle.originalMedia.size > 0) {
            await projectOriginalMediaPort.restore(bundle.manifest.projectId, bundle.originalMedia, isStillChosen);
            if (!isStillChosen()) {
                transaction.abandon();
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
        applied = true;
        await activateImportedOriginals(bundle.manifest.projectId, [...bundle.originalMedia.keys()], isStillChosen);
        notifyUnresolvedReferences(
            bundle.unresolvedReferenceBufferIds.length,
            bundle.unresolvedReferenceOriginals.length
        );
        return true;
    } catch (error) {
        if (!applied) {
            transaction.abandon();
        }
        if (!isStillChosen()) {
            return false;
        }
        notifyUser('Failed to read project file', 'error');
        logger.error(new Error('Import error', { cause: error }));
        return false;
    }
}
