import { type NotificationAction } from '#/utils/Notification/notificationEventBus';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { projectStore } from '../../../stores/projectStore';
import { type ExportProjectFileOutcome } from '../fileIO/exportProjectFile';

export type ProjectFolderFailureReason = 'permission-denied' | 'not-found' | 'disk-full' | 'unknown';

export class ProjectFolderSaveError extends Error {
    readonly folderName: string;
    readonly reason: ProjectFolderFailureReason;
    override readonly cause: unknown;

    constructor(folderName: string, reason: ProjectFolderFailureReason, cause: unknown) {
        super(`[saveProject] Project folder save failed (${reason})`);
        this.name = 'ProjectFolderSaveError';
        this.folderName = folderName;
        this.reason = reason;
        this.cause = cause;
    }
}

const PERMISSION_MESSAGE_RE = /permission|not allowed|read-?only/i;
const NOT_FOUND_MESSAGE_RE = /not found|unplugged|disconnected|no such file/i;
const DISK_FULL_MESSAGE_RE = /quota|no space|disk full/i;

const REASON_DETAIL: Record<Exclude<ProjectFolderFailureReason, 'unknown'>, string> = {
    'permission-denied': 'permission was withdrawn',
    'not-found': 'the drive or folder is not connected',
    'disk-full': 'the drive is full',
};

let lastFailureNotice: { projectId: string; key: string } | null = null;

function readErrorFields(error: unknown): { name: string; code: string; message: string } {
    if (error instanceof Error) {
        const code = 'code' in error && typeof error.code === 'string' ? error.code : '';
        return { name: error.name, code, message: error.message };
    }
    if (typeof error === 'object' && error !== null) {
        const name = 'name' in error && typeof error.name === 'string' ? error.name : '';
        const code = 'code' in error && typeof error.code === 'string' ? error.code : '';
        const message = 'message' in error && typeof error.message === 'string' ? error.message : '';
        return { name, code, message };
    }
    return { name: '', code: '', message: typeof error === 'string' ? error : '' };
}

function classifyReason(error: unknown): ProjectFolderFailureReason {
    const { name, code, message } = readErrorFields(error);
    if (name === 'NotAllowedError' || name === 'SecurityError' || PERMISSION_MESSAGE_RE.test(message)) {
        return 'permission-denied';
    }
    if (name === 'NotFoundError' || code === 'ENOENT' || NOT_FOUND_MESSAGE_RE.test(message)) {
        return 'not-found';
    }
    if (name === 'QuotaExceededError' || code === 'ENOSPC' || DISK_FULL_MESSAGE_RE.test(message)) {
        return 'disk-full';
    }
    return 'unknown';
}

function isProjectStillOpen(projectId: string): boolean {
    return (
        projectStore.value?.projectId === projectId &&
        projectStore.value?.loading === false &&
        projectLoadFailureStore.value === null
    );
}

function claimFailureNotice(projectId: string, key: string, explicitUserSave: boolean): boolean {
    if (!explicitUserSave && lastFailureNotice?.projectId === projectId && lastFailureNotice.key === key) {
        return false;
    }
    lastFailureNotice = { projectId, key };
    return true;
}

function createFolderSaveAction(
    label: string,
    projectId: string,
    execute: () => Promise<boolean>
): NotificationAction {
    return {
        label,
        isValid: () => isProjectStillOpen(projectId),
        execute,
        successMessage: 'Saved to the project folder.',
        refusedMessage: 'Could not save to the project folder yet.',
    };
}

function createDownloadCopyAction(
    projectId: string,
    downloadCopy: () => Promise<ExportProjectFileOutcome>
): NotificationAction {
    return {
        label: 'Download copy',
        isValid: () => isProjectStillOpen(projectId),
        execute: async () => (await downloadCopy()) === 'written',
        successMessage: 'Project copy downloaded.',
        refusedMessage: 'Project copy was not downloaded.',
    };
}

function formatWriteFailureMessage(folderName: string, reason: ProjectFolderFailureReason): string {
    const trimmed = folderName.trim();
    const target = trimmed.length > 0 ? `folder "${trimmed}"` : 'the project folder';
    if (reason === 'unknown') {
        return `Could not save to ${target}. Your changes are still unsaved for this folder.`;
    }
    return `Could not save to ${target} — ${REASON_DETAIL[reason]}. Your changes are still unsaved for this folder.`;
}

function reportLinkUnreadable(input: {
    projectId: string;
    explicitUserSave: boolean;
    chooseFolder: () => Promise<boolean>;
    downloadCopy: () => Promise<ExportProjectFileOutcome>;
}): void {
    const { projectId, explicitUserSave, chooseFolder, downloadCopy } = input;
    if (!claimFailureNotice(projectId, 'bookmark-unreadable', explicitUserSave)) {
        return;
    }
    notifyUser(
        'Saved in the browser. The project folder could not be reached.',
        'warning',
        createFolderSaveAction('Choose folder', projectId, chooseFolder),
        [createDownloadCopyAction(projectId, downloadCopy)]
    );
}

function reportWriteFailure(input: {
    projectId: string;
    folderName: string;
    reason: ProjectFolderFailureReason;
    explicitUserSave: boolean;
    retrySave: () => Promise<boolean>;
    chooseAnotherFolder: () => Promise<boolean>;
    downloadCopy: () => Promise<ExportProjectFileOutcome>;
}): void {
    const { projectId, folderName, reason, explicitUserSave, retrySave, chooseAnotherFolder, downloadCopy } = input;
    if (!claimFailureNotice(projectId, `write:${reason}:${folderName}`, explicitUserSave)) {
        return;
    }
    notifyUser(
        formatWriteFailureMessage(folderName, reason),
        'error',
        createFolderSaveAction('Try again', projectId, retrySave),
        [
            createFolderSaveAction('Choose another folder', projectId, chooseAnotherFolder),
            createDownloadCopyAction(projectId, downloadCopy),
        ]
    );
}

function clear(projectId?: string): void {
    if (!projectId || lastFailureNotice?.projectId === projectId) {
        lastFailureNotice = null;
    }
}

export const folderSaveFailureNotice = {
    classifyReason,
    reportLinkUnreadable,
    reportWriteFailure,
    clear,
};
