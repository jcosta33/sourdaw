import { logger } from '#/infra/logger/appLogger';
import { packageRootDocumentAsCopy, prepareExternalProjectDocument } from '#/modules/CrdtDocument/useCases';
import { formatBackupTimestamp } from '#/utils/formatBackupDetails';

import { createProjectId } from '../../models/ProjectData';
import { readNamedProjectJsonOrThrow } from '../../repositories/project/readNamedProjectJsonOrThrow';
import { projectStore } from '../../stores/projectStore';
import { getProjectSnapshotKey } from '../projectPersistence/getProjectSnapshotKey';
import { forgetPreviousProjectFolder } from '../projectPersistence/helpers/forgetPreviousProjectFolder';
import { type OutgoingProjectDisposition } from '../projectPersistence/helpers/resetCrdtProjectWithTransportStopped';
import {
    runProjectLoadTransaction,
    type ProjectLoadTransaction,
} from '../projectPersistence/helpers/runProjectLoadTransaction';
import { loadProject } from '../projectPersistence/loadProject';
import { pendingProjectReplacements } from '../projectPersistence/pendingProjectReplacements';
import { saveProjectBeforeReplacement } from '../projectPersistence/saveProject/saveProjectBeforeReplacement';

import { readProjectBackup } from './readProjectBackup';

export type OpenProjectBackupAsCopyOptions = {
    mode?: 'normal' | 'recovery';
    copyLabel?: string;
    now?: () => number;
};

export type OpenProjectBackupAsCopyResult =
    | { status: 'committed'; projectId: string; projectName: string; createdAt: number }
    | { status: 'unverified' }
    | { status: 'cancelled' }
    | { status: 'aborted' }
    | { status: 'failed' };

type ReplacementSessionOutcome =
    | { status: 'ready'; outgoingProject: OutgoingProjectDisposition; isStillChosen: () => boolean }
    | { status: 'cancelled' }
    | { status: 'aborted' };

type BackupCopyLoadInput = {
    copyProjectId: string;
    copyName: string;
    copyCreatedAt: number;
    commitDocument: Awaited<ReturnType<typeof prepareExternalProjectDocument>>['commit'];
    transaction: ProjectLoadTransaction;
    outgoingProject: OutgoingProjectDisposition;
    isStillChosen: () => boolean;
    isStillCurrent: () => boolean;
};

async function resolveReplacementSession(mode: 'normal' | 'recovery'): Promise<ReplacementSessionOutcome> {
    if (mode === 'recovery') {
        return {
            status: 'ready',
            outgoingProject: 'discard',
            isStillChosen: () => true,
        };
    }

    const isStillChosen = pendingProjectReplacements.capture();
    const outgoingProject = await saveProjectBeforeReplacement({ shouldContinue: isStillChosen });
    if (outgoingProject === 'stay') {
        return { status: 'cancelled' };
    }
    if (!isStillChosen()) {
        return { status: 'aborted' };
    }
    return {
        status: 'ready',
        outgoingProject,
        isStillChosen,
    };
}

async function allocateUniqueCopyCreatedAt(
    baseCreatedAt: number,
    backupCreatedAt: number,
    activeCreatedAt: number | undefined
): Promise<number> {
    for (let offset = 0; offset < 10_000; offset += 1) {
        const candidate = baseCreatedAt + offset;
        if (candidate === backupCreatedAt || candidate === activeCreatedAt) {
            continue;
        }
        try {
            const existing = await readNamedProjectJsonOrThrow(getProjectSnapshotKey(candidate));
            if (existing !== null) {
                continue;
            }
        } catch (error) {
            logger.warn('[openProjectBackupAsCopy] Could not check named snapshot collision:', error);
        }
        return candidate;
    }
    return baseCreatedAt + 10_000;
}

function buildCopyName(projectName: string, backupCreatedAt: number, copyLabel?: string): string {
    const trimmedName = projectName.trim();
    const baseName = trimmedName.length > 0 ? trimmedName : 'Untitled Project';
    const trimmedLabel = copyLabel?.trim();
    if (trimmedLabel) {
        return `${baseName} (${trimmedLabel})`;
    }
    return `${baseName} (Backup ${formatBackupTimestamp(backupCreatedAt)})`;
}

async function prepareBackupCopyDocument(
    backupId: string,
    rootBytes: Uint8Array,
    identity: { projectId: string; name: string; createdAt: number; updatedAt: number }
): Promise<Awaited<ReturnType<typeof prepareExternalProjectDocument>> | null> {
    try {
        const { sdaw } = packageRootDocumentAsCopy(rootBytes, identity);
        return await prepareExternalProjectDocument(sdaw, identity.projectId);
    } catch (error) {
        logger.warn('[openProjectBackupAsCopy] Backup could not be prepared as copy:', backupId, error);
        return null;
    }
}

async function executeBackupCopyLoad(input: BackupCopyLoadInput): Promise<OpenProjectBackupAsCopyResult> {
    const replacement = { declined: false };
    let loaded: boolean;
    try {
        loaded = await loadProject({
            directory: {
                projectId: input.copyProjectId,
                projectName: input.copyName,
                createdAt: input.copyCreatedAt,
                decodedAudioBuffers: {},
                frozenAudioBuffers: {},
                media: new Map(),
                audioFromBrowserStorage: true,
                commitDocument: input.commitDocument,
            },
            transaction: input.transaction,
            explicit: true,
            outgoingProject: input.outgoingProject,
            shouldProceed: input.isStillChosen,
            onUserDeclined: () => {
                replacement.declined = true;
            },
        });
    } catch (error) {
        if (replacement.declined) {
            return { status: 'cancelled' };
        }
        if (!input.isStillCurrent()) {
            return { status: 'aborted' };
        }
        logger.error(new Error('[openProjectBackupAsCopy] Failed to open backup copy', { cause: error }));
        return { status: 'failed' };
    }

    if (!loaded) {
        if (replacement.declined) {
            return { status: 'cancelled' };
        }
        if (!input.isStillCurrent()) {
            return { status: 'aborted' };
        }
        return { status: 'failed' };
    }

    await forgetPreviousProjectFolder(
        input.copyProjectId,
        'Backup copy opened, but this browser could not update its startup folder.'
    );
    return {
        status: 'committed',
        projectId: input.copyProjectId,
        projectName: input.copyName,
        createdAt: input.copyCreatedAt,
    };
}

type PreparedBackupCopyTarget =
    | {
          status: 'ready';
          copyProjectId: string;
          copyName: string;
          copyCreatedAt: number;
          commitDocument: Awaited<ReturnType<typeof prepareExternalProjectDocument>>['commit'];
      }
    | { status: 'aborted' }
    | { status: 'unverified' }
    | { status: 'failed' };

async function readBackupForCopy(
    backupId: string
): Promise<{ status: 'ok'; record: Awaited<ReturnType<typeof readProjectBackup>> } | { status: 'failed' }> {
    try {
        return { status: 'ok', record: await readProjectBackup(backupId) };
    } catch (error) {
        logger.error(new Error('[openProjectBackupAsCopy] Could not read backup record', { cause: error }));
        return { status: 'failed' };
    }
}

async function prepareBackupCopyTarget(
    backupId: string,
    now: () => number,
    copyLabel: string | undefined,
    isStillCurrent: () => boolean
): Promise<PreparedBackupCopyTarget> {
    const readResult = await readBackupForCopy(backupId);
    if (!isStillCurrent()) {
        return { status: 'aborted' };
    }
    if (readResult.status === 'failed') {
        return { status: 'failed' };
    }
    const { record } = readResult;
    if (record === null) {
        return { status: 'unverified' };
    }

    const copyProjectId = createProjectId();
    const copyCreatedAt = await allocateUniqueCopyCreatedAt(now(), record.createdAt, projectStore.value?.createdAt);
    if (!isStillCurrent()) {
        return { status: 'aborted' };
    }

    const copyName = buildCopyName(record.projectName, record.createdAt, copyLabel);
    const prepared = await prepareBackupCopyDocument(backupId, record.rootBytes, {
        projectId: copyProjectId,
        name: copyName,
        createdAt: copyCreatedAt,
        updatedAt: copyCreatedAt,
    });
    if (!isStillCurrent()) {
        return { status: 'aborted' };
    }
    if (prepared === null) {
        return { status: 'unverified' };
    }

    return {
        status: 'ready',
        copyProjectId,
        copyName,
        copyCreatedAt,
        commitDocument: prepared.commit,
    };
}

/**
 * Open a verified automatic backup as an independent new project copy with a
 * fresh `projectId` and non-colliding `createdAt`, loading audio from browser storage.
 */
export async function openProjectBackupAsCopy(
    backupId: string,
    options?: OpenProjectBackupAsCopyOptions
): Promise<OpenProjectBackupAsCopyResult> {
    if (!backupId) {
        return { status: 'unverified' };
    }

    const mode = options?.mode ?? 'normal';
    const session = await resolveReplacementSession(mode);
    if (session.status !== 'ready') {
        return session;
    }

    const { outgoingProject, isStillChosen } = session;
    const transaction = runProjectLoadTransaction();
    function isStillCurrent(): boolean {
        return !transaction.signal.aborted && transaction.canActivate() && isStillChosen();
    }

    const target = await prepareBackupCopyTarget(
        backupId,
        options?.now ?? Date.now,
        options?.copyLabel,
        isStillCurrent
    );
    if (target.status !== 'ready') {
        transaction.abandon();
        return target;
    }

    return executeBackupCopyLoad({
        copyProjectId: target.copyProjectId,
        copyName: target.copyName,
        copyCreatedAt: target.copyCreatedAt,
        commitDocument: target.commitDocument,
        transaction,
        outgoingProject,
        isStillChosen,
        isStillCurrent,
    });
}
