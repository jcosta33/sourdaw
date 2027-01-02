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

export class ProjectFolderAndBrowserSaveError extends Error {
    readonly folderError: ProjectFolderSaveError;
    readonly browserError: unknown;

    constructor(folderError: ProjectFolderSaveError, browserError: unknown) {
        super('[saveProject] Project folder and browser copy save failed', { cause: browserError });
        this.name = 'ProjectFolderAndBrowserSaveError';
        this.folderError = folderError;
        this.browserError = browserError;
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

let lastFailureNotice: { sessionIdentity: string; key: string } | null = null;

function readStringProperty(target: object, key: string): string {
    const value: unknown = Reflect.get(target, key);
    return typeof value === 'string' ? value : '';
}

function readErrorFields(error: unknown): { name: string; code: string; message: string } {
    if (typeof error === 'object' && error !== null) {
        return {
            name: readStringProperty(error, 'name'),
            code: readStringProperty(error, 'code'),
            message: readStringProperty(error, 'message'),
        };
    }
    return { name: '', code: '', message: typeof error === 'string' ? error : '' };
}

function collectErrorChain(error: unknown): unknown[] {
    const chain: unknown[] = [];
    const visited = new Set<unknown>();
    const queue: unknown[] = [error];

    while (queue.length > 0) {
        const current = queue.shift();
        if (current === undefined || current === null || visited.has(current)) {
            continue;
        }
        visited.add(current);
        chain.push(current);

        if (typeof current !== 'object') {
            continue;
        }
        const cause: unknown = Reflect.get(current, 'cause');
        if (cause !== undefined && cause !== null) {
            queue.push(cause);
        }
        const nested: unknown = Reflect.get(current, 'errors');
        if (Array.isArray(nested)) {
            for (const entry of nested) {
                queue.push(entry);
            }
        }
    }
    return chain;
}

function classifySingleReason(error: unknown): ProjectFolderFailureReason {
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

function classifyReason(error: unknown): ProjectFolderFailureReason {
    for (const candidate of collectErrorChain(error)) {
        const reason = classifySingleReason(candidate);
        if (reason !== 'unknown') {
            return reason;
        }
    }
    return 'unknown';
}

function isProjectStillOpen(projectId: string): boolean {
    const project = projectStore.value;
    return (
        project !== null &&
        project.projectId === projectId &&
        project.loading === false &&
        projectLoadFailureStore.value === null
    );
}

function claimFailureNotice(sessionIdentity: string, key: string, explicitUserSave: boolean): boolean {
    if (!explicitUserSave && lastFailureNotice?.sessionIdentity === sessionIdentity && lastFailureNotice.key === key) {
        return false;
    }
    lastFailureNotice = { sessionIdentity, key };
    return true;
}

function createFolderSaveAction(label: string, projectId: string, execute: () => Promise<boolean>): NotificationAction {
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

function formatFolderTarget(folderName: string): string {
    const trimmed = folderName.trim();
    return trimmed.length > 0 ? `folder "${trimmed}"` : 'the project folder';
}

function formatWriteFailureMessage(folderName: string, reason: ProjectFolderFailureReason): string {
    const target = formatFolderTarget(folderName);
    if (reason === 'unknown') {
        return `Could not save to ${target}. Your changes are still unsaved for this folder.`;
    }
    return `Could not save to ${target} — ${REASON_DETAIL[reason]}. Your changes are still unsaved for this folder.`;
}

function formatWriteAndBrowserFailureMessage(folderName: string, reason: ProjectFolderFailureReason): string {
    const target = formatFolderTarget(folderName);
    if (reason === 'unknown') {
        return `Could not save to ${target}, and the browser copy could not be saved either. Your changes are still unsaved.`;
    }
    return `Could not save to ${target} — ${REASON_DETAIL[reason]} — and the browser copy could not be saved either. Your changes are still unsaved.`;
}

function reportLinkUnreadable(input: {
    projectId: string;
    sessionIdentity: string;
    explicitUserSave: boolean;
    chooseFolder: () => Promise<boolean>;
    downloadCopy: () => Promise<ExportProjectFileOutcome>;
}): void {
    const { projectId, sessionIdentity, explicitUserSave, chooseFolder, downloadCopy } = input;
    if (!claimFailureNotice(sessionIdentity, 'bookmark-unreadable', explicitUserSave)) {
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
    sessionIdentity: string;
    folderName: string;
    reason: ProjectFolderFailureReason;
    explicitUserSave: boolean;
    retrySave: () => Promise<boolean>;
    chooseAnotherFolder: () => Promise<boolean>;
    downloadCopy: () => Promise<ExportProjectFileOutcome>;
}): void {
    const {
        projectId,
        sessionIdentity,
        folderName,
        reason,
        explicitUserSave,
        retrySave,
        chooseAnotherFolder,
        downloadCopy,
    } = input;
    if (!claimFailureNotice(sessionIdentity, `write:${reason}:${folderName}`, explicitUserSave)) {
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

function reportWriteAndBrowserFailure(input: {
    projectId: string;
    folderName: string;
    reason: ProjectFolderFailureReason;
    retrySave: () => Promise<boolean>;
    chooseAnotherFolder: () => Promise<boolean>;
    downloadCopy: () => Promise<ExportProjectFileOutcome>;
}): void {
    const { projectId, folderName, reason, retrySave, chooseAnotherFolder, downloadCopy } = input;
    notifyUser(
        formatWriteAndBrowserFailureMessage(folderName, reason),
        'error',
        createFolderSaveAction('Try again', projectId, retrySave),
        [
            createFolderSaveAction('Choose another folder', projectId, chooseAnotherFolder),
            createDownloadCopyAction(projectId, downloadCopy),
        ]
    );
}

function reportFolderWritesPaused(input: {
    projectId: string;
    sessionIdentity: string;
    folderName: string;
    explicitUserSave: boolean;
    downloadCopy: () => Promise<ExportProjectFileOutcome>;
}): void {
    const { projectId, sessionIdentity, folderName, explicitUserSave, downloadCopy } = input;
    if (!claimFailureNotice(sessionIdentity, `paused:${folderName}`, explicitUserSave)) {
        return;
    }
    const target = formatFolderTarget(folderName);
    notifyUser(
        `Saved in the browser. Updates to ${target} are paused — nothing was written to the folder.`,
        'warning',
        createDownloadCopyAction(projectId, downloadCopy)
    );
}

function clear(sessionIdentity?: string): void {
    if (!sessionIdentity || lastFailureNotice?.sessionIdentity === sessionIdentity) {
        lastFailureNotice = null;
    }
}

export const folderSaveFailureNotice = {
    classifyReason,
    collectErrorChain,
    reportLinkUnreadable,
    reportWriteFailure,
    reportWriteAndBrowserFailure,
    reportFolderWritesPaused,
    clear,
};
