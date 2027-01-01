import type { ProjectBackupRecord, ProjectBackupStorageLocation } from './projectBackupTypes';

type ValidBackupFields = {
    backupId: string;
    projectId: string;
    projectName: string;
    createdAt: number;
    projectRevision: string;
};

type ValidPayloadFields = {
    byteLength: number;
    sha256: string;
    audioBufferIds: readonly string[];
    audioOwnershipToken: string;
    storageLocation: ProjectBackupStorageLocation;
    rootBytes: Uint8Array;
};

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isStorageLocation(value: unknown): value is ProjectBackupStorageLocation {
    return value === 'browser' || value === 'folder';
}

function isAudioBufferIdList(value: unknown): value is readonly string[] {
    return Array.isArray(value) && value.every(isNonEmptyString);
}

function isValidTimestamp(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isValidByteLength(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function hasValidBackupFields(
    candidate: Record<string, unknown>
): candidate is Record<string, unknown> & ValidBackupFields {
    return (
        isNonEmptyString(candidate.backupId) &&
        isNonEmptyString(candidate.projectId) &&
        typeof candidate.projectName === 'string' &&
        isValidTimestamp(candidate.createdAt) &&
        typeof candidate.projectRevision === 'string'
    );
}

function hasValidPayloadFields(
    candidate: Record<string, unknown>
): candidate is Record<string, unknown> & ValidPayloadFields {
    return (
        isValidByteLength(candidate.byteLength) &&
        isNonEmptyString(candidate.sha256) &&
        isAudioBufferIdList(candidate.audioBufferIds) &&
        typeof candidate.audioOwnershipToken === 'string' &&
        isStorageLocation(candidate.storageLocation) &&
        candidate.rootBytes instanceof Uint8Array
    );
}

/** Validate and normalize a raw IndexedDB backup record; returns null when corrupt or incomplete. */
export function parseProjectBackupRecord(value: unknown): ProjectBackupRecord | null {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return null;
    }

    const candidate = value as Record<string, unknown>;
    if (!hasValidBackupFields(candidate) || !hasValidPayloadFields(candidate)) {
        return null;
    }

    const folderFileName = candidate.folderFileName;
    if (folderFileName !== undefined && !isNonEmptyString(folderFileName)) {
        return null;
    }

    const parsed: ProjectBackupRecord = {
        backupId: candidate.backupId,
        projectId: candidate.projectId,
        projectName: candidate.projectName,
        createdAt: candidate.createdAt,
        projectRevision: candidate.projectRevision,
        byteLength: candidate.byteLength,
        sha256: candidate.sha256,
        audioBufferIds: [...candidate.audioBufferIds],
        audioOwnershipToken: candidate.audioOwnershipToken,
        storageLocation: candidate.storageLocation,
        rootBytes: candidate.rootBytes,
    };
    if (folderFileName !== undefined) {
        parsed.folderFileName = folderFileName;
    }
    return parsed;
}
