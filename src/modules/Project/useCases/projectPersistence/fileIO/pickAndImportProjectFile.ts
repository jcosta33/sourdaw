import { blobToRandomAccessZipSource } from '#/infra/archive/readRandomAccessZip';
import { logger } from '#/infra/logger/appLogger';
import { getAudioContext } from '#/modules/AudioEngine/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { checkProjectDataVersion } from '../../../models/ProjectData';
import { createProjectVersionTooNewError } from '../../../models/ProjectVersionError';
import { projectOriginalMediaPort } from '../../../ports/projectOriginalMediaPort';
import { readPortableProjectBundle } from '../../../repositories/project/portableProjectBundleReader';
import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { pickFiles } from '../../fileDialog';
import { collectProjectAllBufferIds } from '../helpers/collectProjectAllBufferIds';
import { collectProjectOriginalHashes } from '../helpers/collectProjectOriginalHashes';
import { getNewerProjectVersionMessage } from '../helpers/getNewerProjectVersionMessage';
import { isHydratableProjectData, type HydratableProjectData } from '../helpers/isHydratableProjectData';
import { isNewerProjectVersionError } from '../helpers/isNewerProjectVersionError';
import { normalizeLegacyProjectData } from '../helpers/normalizeLegacyProjectData';
import { runProjectLoadTransaction, type ProjectLoadTransaction } from '../helpers/runProjectLoadTransaction';
import { pendingProjectReplacements } from '../pendingProjectReplacements';
import { settleOutgoingProject } from '../saveProject/settleOutgoingProject';

import { applyImportedProjectData } from './applyImportedProjectData';
import { readProjectOriginalMediaArchive } from './readProjectOriginalMediaArchive';

type ApplyImportedProjectDataInput = Parameters<typeof applyImportedProjectData>[0];

type PreparedProjectImport = {
    data: unknown;
    decodedAudioBuffers?: ApplyImportedProjectDataInput['decodedAudioBuffers'];
    decodedDurabilitySources?: ApplyImportedProjectDataInput['decodedDurabilitySources'];
    decodedFreezeProjectIds?: ApplyImportedProjectDataInput['decodedFreezeProjectIds'];
    originals: { projectId: string; hashes: readonly string[] } | null;
    unresolvedAudioCount: number;
    unresolvedOriginalCount: number;
};

function validatePortableSnapshot(
    raw: unknown,
    manifestProjectId: string
): {
    data: HydratableProjectData;
    expectedBufferIds: readonly string[];
    expectedOriginalHashes: readonly string[];
} {
    const versionCheck = checkProjectDataVersion(raw);
    if (versionCheck.status === 'too-new') {
        throw createProjectVersionTooNewError(
            `Project version ${versionCheck.version} requires a newer version of Sourdaw`
        );
    }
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
    hashes: readonly string[],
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

async function readPortableImport(
    file: File,
    isStillChosen: () => boolean,
    transaction: ProjectLoadTransaction
): Promise<PreparedProjectImport | null> {
    const audioContext = getAudioContext();
    const bundle = await readPortableProjectBundle(blobToRandomAccessZipSource(file), {
        createAudioBuffer: (numberOfChannels, length, sampleRate) =>
            audioContext.createBuffer(numberOfChannels, length, sampleRate),
        validateSnapshot: validatePortableSnapshot,
        shouldContinue: isStillChosen,
    });
    if (!isStillChosen()) {
        transaction.abandon();
        return null;
    }
    if (bundle.originalMedia.size > 0) {
        await projectOriginalMediaPort.restore(bundle.manifest.projectId, bundle.originalMedia, isStillChosen);
        if (!isStillChosen()) {
            transaction.abandon();
            return null;
        }
    }

    return {
        data: bundle.data,
        decodedAudioBuffers: bundle.decodedAudioBuffers,
        decodedDurabilitySources: bundle.decodedDurabilitySources,
        decodedFreezeProjectIds: bundle.decodedFreezeProjectIds,
        originals: { projectId: bundle.manifest.projectId, hashes: [...bundle.originalMedia.keys()] },
        unresolvedAudioCount: bundle.unresolvedReferenceBufferIds.length,
        unresolvedOriginalCount: bundle.unresolvedReferenceOriginals.length,
    };
}

async function readLegacyImport(
    file: File,
    isStillChosen: () => boolean,
    transaction: ProjectLoadTransaction
): Promise<PreparedProjectImport | null> {
    const content = await file.text();
    if (!isStillChosen()) {
        transaction.abandon();
        return null;
    }
    const parsed: unknown = JSON.parse(content);
    const versionCheck = checkProjectDataVersion(parsed);
    if (versionCheck.status === 'too-new') {
        throw createProjectVersionTooNewError(
            `Project version ${versionCheck.version} requires a newer version of Sourdaw`
        );
    }
    const archive = readProjectOriginalMediaArchive(parsed);
    // Normalize once before matching the archive: a version-1 file mints its project identity
    // here, and restore, apply and activate must all own originals under that same identity.
    const normalized = normalizeLegacyProjectData(parsed);
    let originals: PreparedProjectImport['originals'] = null;
    if (archive) {
        const projectId = requireMatchingArchiveProjectId(normalized, archive);
        await projectOriginalMediaPort.restore(projectId, archive.media, isStillChosen);
        if (!isStillChosen()) {
            transaction.abandon();
            return null;
        }
        originals = { projectId, hashes: [...archive.media.keys()] };
    }

    return {
        data: normalized,
        originals,
        unresolvedAudioCount: 0,
        unresolvedOriginalCount: 0,
    };
}

function hasZipHeader(header: Uint8Array): boolean {
    // Portable bundles start with a `PK` ZIP local header; pre-#9581 exports are flat JSON.
    return header.byteLength >= 2 && header[0] === 0x50 && header[1] === 0x4b;
}

async function readProjectImportSource(
    file: File,
    isStillChosen: () => boolean,
    transaction: ProjectLoadTransaction
): Promise<PreparedProjectImport | null> {
    const header = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    if (hasZipHeader(header)) {
        return readPortableImport(file, isStillChosen, transaction);
    }
    return readLegacyImport(file, isStillChosen, transaction);
}

async function executeProjectImport(input: {
    file: File;
    outgoingProject: NonNullable<ApplyImportedProjectDataInput['outgoingProject']>;
    isStillChosen: () => boolean;
    transaction: ProjectLoadTransaction;
}): Promise<boolean> {
    let applied = false;

    try {
        const prepared = await readProjectImportSource(input.file, input.isStillChosen, input.transaction);
        if (!prepared) {
            return false;
        }

        const imported = await applyImportedProjectData({
            data: prepared.data,
            decodedAudioBuffers: prepared.decodedAudioBuffers,
            decodedDurabilitySources: prepared.decodedDurabilitySources,
            decodedFreezeProjectIds: prepared.decodedFreezeProjectIds,
            outgoingProject: input.outgoingProject,
            shouldProceed: input.isStillChosen,
            transaction: input.transaction,
        });
        if (!imported) {
            // A withdrawn import kept the open project, which is what the user chose.
            if (!input.isStillChosen()) {
                return false;
            }
            if (projectLoadFailureStore.value) {
                return false;
            }
            notifyUser('Invalid project file format', 'error');
            return false;
        }
        applied = true;
        if (prepared.originals) {
            await activateImportedOriginals(
                prepared.originals.projectId,
                prepared.originals.hashes,
                input.isStillChosen
            );
        }
        notifyUnresolvedReferences(prepared.unresolvedAudioCount, prepared.unresolvedOriginalCount);
        return true;
    } catch (error) {
        if (!applied) {
            input.transaction.abandon();
        }
        if (!input.isStillChosen()) {
            return false;
        }
        if (isNewerProjectVersionError(error)) {
            notifyUser(getNewerProjectVersionMessage(), 'error');
            logger.warn('Refused newer project version import', error);
            return false;
        }
        notifyUser('Failed to read project file', 'error');
        logger.error(new Error('Import error', { cause: error }));
        return false;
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
