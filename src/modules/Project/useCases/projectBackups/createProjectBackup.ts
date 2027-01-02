import { logger } from '#/infra/logger/appLogger';
import { withProjectAudioStorageLock } from '#/infra/storage/withProjectAudioStorageLock';
import {
    acquireCheckpointAudioRetention,
    ensureCachedAudioBuffersDurable,
    releaseCheckpointAudioRetention,
} from '#/modules/AudioEngine/useCases';
import {
    captureCheckpointRoot,
    inspectCheckpointRootMedia,
    packageRootDocument,
    settlePendingProjectWritesAndCaptureRevision,
} from '#/modules/CrdtDocument/useCases';
import { getTransportState } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { deleteProjectBackupRecord } from '../../repositories/projectBackups/deleteProjectBackupRecord';
import { deleteProjectFolderBackup } from '../../repositories/projectBackups/deleteProjectFolderBackup';
import { listProjectBackupMetadata } from '../../repositories/projectBackups/listProjectBackupMetadata';
import { readProjectBackupRecord } from '../../repositories/projectBackups/readProjectBackupRecord';
import { writeProjectBackupRecord } from '../../repositories/projectBackups/writeProjectBackupRecord';
import { writeProjectFolderBackup } from '../../repositories/projectBackups/writeProjectFolderBackup';
import { projectLoadFailureStore } from '../../stores/projectLoadFailureStore';
import { projectStore } from '../../stores/projectStore';
import { pausedProjectDirectoryWrites } from '../projectPersistence/helpers/pausedProjectDirectoryWrites';

import { backupRetentionPruner } from './backupRetentionPruner';
import { hashBackupBytes } from './hashBackupBytes';
import { pinnedProjectBackups } from './pinnedProjectBackups';

import type { ProjectBackupMetadata } from '../../repositories/projectBackups/projectBackupTypes';

type CreateProjectBackupOptions = {
    maxCount?: number;
    now?: () => number;
    reuseIfUnchanged?: boolean;
    pinFromAutoPrune?: boolean;
    notifyOnFailure?: boolean;
};

type CreateProjectBackupSkipReason =
    'load-failed' | 'no-project' | 'loading' | 'recording' | 'unchanged' | 'superseded';

type CreateProjectBackupFailureReason =
    'audio-durability-failed' | 'quota-exceeded' | 'verification-failed' | 'write-failed';

type CreateProjectBackupResult =
    | { status: 'created'; backup: ProjectBackupMetadata }
    | { status: 'skipped'; reason: CreateProjectBackupSkipReason }
    | { status: 'failed'; reason: CreateProjectBackupFailureReason; message: string };

type AudioRetentionAcquisitionOutcome =
    | { status: 'retained'; ownershipToken: string }
    | { status: 'skipped'; reason: 'superseded' }
    | { status: 'failed'; reason: 'audio-durability-failed'; message: string };

type PreparedBackupCapture = {
    rootBytes: Uint8Array;
    projectRevision: string;
    audioBufferIds: readonly string[];
    sha256: string;
};

type PrepareBackupOutcome =
    | { status: 'ready'; capture: PreparedBackupCapture }
    | { status: 'reused'; backup: ProjectBackupMetadata }
    | { status: 'skipped'; reason: 'unchanged' | 'superseded' }
    | { status: 'failed'; reason: 'quota-exceeded' | 'verification-failed' | 'write-failed'; message: string };

type ActiveBackupSessionOutcome =
    | { status: 'ready'; projectId: string; projectName: string }
    | { status: 'skipped'; reason: 'load-failed' | 'no-project' | 'loading' | 'recording' };

let backupQueue: Promise<void> = Promise.resolve();

function runSerializedBackup(operation: () => Promise<CreateProjectBackupResult>): Promise<CreateProjectBackupResult> {
    const result = backupQueue.then(operation);
    backupQueue = result.then(
        () => undefined,
        () => undefined
    );
    return result;
}

function notifyBackupFailure(notifyOnFailure: boolean, notice: string): void {
    if (notifyOnFailure) {
        notifyUser(notice, 'error');
    }
}

class BackupVerificationError extends Error {}

function getActiveBackupSession(): ActiveBackupSessionOutcome {
    if (projectLoadFailureStore.value !== null) {
        return { status: 'skipped', reason: 'load-failed' };
    }

    const project = projectStore.value;
    if (!project?.projectId) {
        return { status: 'skipped', reason: 'no-project' };
    }
    if (project.loading || project.identityMigrationPending === true || project.initialized === false) {
        return { status: 'skipped', reason: 'loading' };
    }
    if (getTransportState()?.isRecording === true) {
        return { status: 'skipped', reason: 'recording' };
    }

    return { status: 'ready', projectId: project.projectId, projectName: project.name };
}

function isActiveBackupSession(projectId: string): boolean {
    const current = projectStore.value;
    return (
        current?.projectId === projectId &&
        !current.loading &&
        current.identityMigrationPending !== true &&
        current.initialized !== false &&
        getTransportState()?.isRecording !== true
    );
}

function resolveMaxCount(maxCount: number | undefined): number {
    if (typeof maxCount === 'number' && Number.isFinite(maxCount)) {
        return maxCount;
    }
    return 10;
}

function isQuotaError(error: unknown, message: string): boolean {
    return (
        (error instanceof DOMException && error.name === 'QuotaExceededError') ||
        /quota|disk full|no space/i.test(message)
    );
}

function isVerificationError(error: unknown, message: string): boolean {
    return error instanceof BackupVerificationError || /failed verification/i.test(message);
}

async function acquireBackupAudioRetention(
    backupId: string,
    projectId: string,
    audioBufferIds: readonly string[],
    notifyOnFailure: boolean
): Promise<AudioRetentionAcquisitionOutcome> {
    const durabilityReceipt = await ensureCachedAudioBuffersDurable(audioBufferIds);
    if (durabilityReceipt.status === 'superseded') {
        return { status: 'skipped', reason: 'superseded' };
    }
    if (durabilityReceipt.status !== 'durable') {
        const failedList = durabilityReceipt.failedIds.join(', ') || 'unknown';
        const message = `Audio buffers could not be made durable (${failedList})`;
        logger.warn('[createProjectBackup] Audio durability failed:', message);
        notifyBackupFailure(notifyOnFailure, 'Automatic backup failed — project audio could not be secured.');
        return { status: 'failed', reason: 'audio-durability-failed', message };
    }

    try {
        const retentionResult = await withProjectAudioStorageLock((scope) =>
            acquireCheckpointAudioRetention({
                checkpointId: backupId,
                projectOwnerId: projectId,
                durabilityReceipt,
                scope,
            })
        );
        if (retentionResult.status === 'superseded') {
            return { status: 'skipped', reason: 'superseded' };
        }
        if (retentionResult.status === 'cleanup-failed') {
            await releaseCheckpointAudioRetention({
                checkpointId: backupId,
                projectOwnerId: projectId,
                ownershipToken: retentionResult.ownershipToken,
            }).catch((releaseError: unknown) => {
                logger.warn('[createProjectBackup] Failed to clean up superseded audio retention:', releaseError);
            });
            return { status: 'skipped', reason: 'superseded' };
        }
        return { status: 'retained', ownershipToken: retentionResult.ownershipToken };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn('[createProjectBackup] Audio retention acquisition failed:', error);
        notifyBackupFailure(notifyOnFailure, 'Automatic backup failed — project audio could not be secured.');
        return { status: 'failed', reason: 'audio-durability-failed', message };
    } finally {
        durabilityReceipt.release();
    }
}

async function verifyPersistedBackup(
    backupId: string,
    expectedRootBytes: Uint8Array,
    expectedSha256: string
): Promise<void> {
    const readBack = await readProjectBackupRecord(backupId);
    if (readBack === null) {
        throw new BackupVerificationError('Backup record was missing on verification read-back.');
    }
    if (readBack.rootBytes.byteLength !== expectedRootBytes.byteLength) {
        throw new BackupVerificationError('Backup byte length mismatched on verification read-back.');
    }
    if ((await hashBackupBytes(readBack.rootBytes)) !== expectedSha256) {
        throw new BackupVerificationError('Backup checksum mismatched on verification read-back.');
    }
    try {
        await inspectCheckpointRootMedia({ rootBytes: readBack.rootBytes });
    } catch (error) {
        throw new BackupVerificationError('Backup root media inspection failed on verification read-back.', {
            cause: error,
        });
    }
}

async function rollbackFailedBackup(input: {
    backupId: string;
    projectId: string;
    ownershipToken: string;
    wroteIdbRecord: boolean;
    folderFileName: string | undefined;
}): Promise<void> {
    const { backupId, projectId, ownershipToken, wroteIdbRecord, folderFileName } = input;
    if (wroteIdbRecord) {
        await deleteProjectBackupRecord(backupId).catch((error: unknown) => {
            logger.warn('[createProjectBackup] Failed to remove unverified backup record:', backupId, error);
        });
    }
    if (folderFileName !== undefined) {
        await deleteProjectFolderBackup({ projectId, fileName: folderFileName }).catch((error: unknown) => {
            logger.warn('[createProjectBackup] Failed to remove unverified folder backup:', folderFileName, error);
        });
    }
    await releaseCheckpointAudioRetention({
        checkpointId: backupId,
        projectOwnerId: projectId,
        ownershipToken,
    }).catch((error: unknown) => {
        logger.warn('[createProjectBackup] Failed to release audio retention on rollback:', backupId, error);
    });
}

function reportWriteOrVerificationFailure(
    error: unknown,
    notifyOnFailure: boolean
): { status: 'failed'; reason: 'quota-exceeded' | 'verification-failed' | 'write-failed'; message: string } {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn('[createProjectBackup] Backup persistence or verification failed:', error);
    let reason: 'quota-exceeded' | 'verification-failed' | 'write-failed' = 'write-failed';
    let notice = 'Automatic backup failed — could not write backup.';
    if (isQuotaError(error, message)) {
        reason = 'quota-exceeded';
        notice = 'Automatic backup failed — storage is full. Free space to keep backups.';
    } else if (isVerificationError(error, message)) {
        reason = 'verification-failed';
        notice = 'Automatic backup failed — the backup could not be verified.';
    }
    notifyBackupFailure(notifyOnFailure, notice);
    return { status: 'failed', reason, message };
}

async function captureBackupRootOrSkip(
    projectId: string
): Promise<{ status: 'captured'; rootBytes: Uint8Array; projectRevision: string } | { status: 'skipped' }> {
    try {
        const captured = await captureCheckpointRoot();
        if (!isActiveBackupSession(projectId)) {
            return { status: 'skipped' };
        }
        return { status: 'captured', ...captured };
    } catch (error) {
        if (error instanceof Error && error.message.includes('Project changed during checkpoint capture')) {
            return { status: 'skipped' };
        }
        throw error;
    }
}

async function prepareBackupCapture(input: {
    projectId: string;
    reuseIfUnchanged: boolean;
    notifyOnFailure: boolean;
}): Promise<PrepareBackupOutcome> {
    const { projectId, reuseIfUnchanged, notifyOnFailure } = input;
    try {
        const currentRevision = settlePendingProjectWritesAndCaptureRevision();
        const existing = await listProjectBackupMetadata(projectId);
        if (existing[0]?.projectRevision === currentRevision) {
            if (reuseIfUnchanged) {
                return { status: 'reused', backup: existing[0] };
            }
            return { status: 'skipped', reason: 'unchanged' };
        }

        const captured = await captureBackupRootOrSkip(projectId);
        if (captured.status !== 'captured') {
            return { status: 'skipped', reason: 'superseded' };
        }

        const { audioBufferIds } = await inspectCheckpointRootMedia({ rootBytes: captured.rootBytes });
        if (!isActiveBackupSession(projectId)) {
            return { status: 'skipped', reason: 'superseded' };
        }

        const sha256 = await hashBackupBytes(captured.rootBytes);
        return {
            status: 'ready',
            capture: {
                rootBytes: captured.rootBytes,
                projectRevision: captured.projectRevision,
                audioBufferIds,
                sha256,
            },
        };
    } catch (error) {
        return reportWriteOrVerificationFailure(error, notifyOnFailure);
    }
}

async function persistAndVerifyBackup(input: {
    backupId: string;
    projectId: string;
    projectName: string;
    createdAt: number;
    maxCount: number;
    ownershipToken: string;
    capture: PreparedBackupCapture;
    pinFromAutoPrune: boolean;
    notifyOnFailure: boolean;
}): Promise<CreateProjectBackupResult> {
    const { backupId, projectId, projectName, createdAt, maxCount, ownershipToken, capture, pinFromAutoPrune } = input;
    let wroteIdbRecord = false;
    let folderFileName: string | undefined;
    let pinned = false;

    try {
        let folderResult: Awaited<ReturnType<typeof writeProjectFolderBackup>> = { written: false };
        if (!pausedProjectDirectoryWrites.isPaused(projectId)) {
            folderResult = await writeProjectFolderBackup({
                projectId,
                backupId,
                createdAt,
                encodeSdaw: () => packageRootDocument(capture.rootBytes).sdaw,
            });
        }
        folderFileName = folderResult.written ? folderResult.fileName : undefined;
        const metadata: ProjectBackupMetadata = {
            backupId,
            projectId,
            projectName,
            createdAt,
            projectRevision: capture.projectRevision,
            byteLength: capture.rootBytes.byteLength,
            sha256: capture.sha256,
            audioBufferIds: [...capture.audioBufferIds],
            audioOwnershipToken: ownershipToken,
            storageLocation: folderResult.written ? 'folder' : 'browser',
        };
        if (folderFileName !== undefined) {
            metadata.folderFileName = folderFileName;
        }

        await writeProjectBackupRecord({ ...metadata, rootBytes: capture.rootBytes });
        wroteIdbRecord = true;

        await verifyPersistedBackup(backupId, capture.rootBytes, capture.sha256);
        if (pinFromAutoPrune) {
            pinnedProjectBackups.pin(backupId);
            pinned = true;
        }
        await backupRetentionPruner.pruneExcessBackups(projectId, backupId, maxCount);

        return { status: 'created', backup: metadata };
    } catch (error) {
        if (pinned) {
            pinnedProjectBackups.release(backupId);
        }
        await rollbackFailedBackup({ backupId, projectId, ownershipToken, wroteIdbRecord, folderFileName });
        return reportWriteOrVerificationFailure(error, input.notifyOnFailure);
    }
}

async function executeCreateProjectBackup(options?: CreateProjectBackupOptions): Promise<CreateProjectBackupResult> {
    await backupRetentionPruner.drainPendingReleases();

    const session = getActiveBackupSession();
    if (session.status !== 'ready') {
        return session;
    }

    const reuseIfUnchanged = options?.reuseIfUnchanged === true;
    const pinFromAutoPrune = options?.pinFromAutoPrune === true;
    const notifyOnFailure = options?.notifyOnFailure !== false;

    const prepared = await prepareBackupCapture({ projectId: session.projectId, reuseIfUnchanged, notifyOnFailure });
    if (prepared.status === 'reused') {
        if (pinFromAutoPrune) {
            pinnedProjectBackups.pin(prepared.backup.backupId);
        }
        return { status: 'created', backup: prepared.backup };
    }
    if (prepared.status !== 'ready') {
        return prepared;
    }

    const backupId = crypto.randomUUID();
    const createdAt = (options?.now ?? Date.now)();
    const retention = await acquireBackupAudioRetention(
        backupId,
        session.projectId,
        prepared.capture.audioBufferIds,
        notifyOnFailure
    );
    if (retention.status !== 'retained') {
        return retention;
    }

    return persistAndVerifyBackup({
        backupId,
        projectId: session.projectId,
        projectName: session.projectName,
        createdAt,
        maxCount: resolveMaxCount(options?.maxCount),
        ownershipToken: retention.ownershipToken,
        capture: prepared.capture,
        pinFromAutoPrune,
        notifyOnFailure,
    });
}

/**
 * Create a dated project backup off-thread, retain its referenced audio buffers,
 * verify the persisted backup before pruning older copies, and enforce maxCount.
 */
export function createProjectBackup(options?: CreateProjectBackupOptions): Promise<CreateProjectBackupResult> {
    return runSerializedBackup(() => executeCreateProjectBackup(options));
}
