import { logger } from '#/infra/logger/appLogger';
import { inspectStoredProjectCopy } from '#/modules/CrdtDocument/useCases';

import { CURRENT_PROJECT_VERSION } from '../../../models/ProjectData';
import {
    projectDirectoryBinding,
    type ProjectDirectoryBinding,
} from '../../../repositories/project/projectDirectoryBinding';
import { type ProjectStartupFolderFailureReason } from '../../../stores/projectLoadFailureStore';
import { projectStore } from '../../../stores/projectStore';
import { getRecentProjects } from '../../recentProjects/helpers';
import { reportProjectLoadFailure } from '../../reportProjectLoadFailure';
import { prepareProjectDirectoryRead, type PreparedProjectDirectoryRead } from '../projectDirectoryRead';

import { classifyStartupFolderFailureReason } from './classifyStartupFolderFailureReason';
import { isNewerProjectVersionError } from './isNewerProjectVersionError';
import { pendingStartupFolderBinding } from './pendingStartupFolderBinding';

export type ResolveBootDirectoryResult =
    | { status: 'none' }
    | { status: 'aborted' }
    | { status: 'failed' }
    | { status: 'ready'; binding: ProjectDirectoryBinding; directory: PreparedProjectDirectoryRead };

function formatFolderLabel(folderName: string): string {
    const trimmed = folderName.trim();
    return trimmed.length > 0 ? `“${trimmed}”` : 'the project folder';
}

function buildStartupFolderFailureMessage(
    reason: ProjectStartupFolderFailureReason,
    folderName: string,
    hasUsableBrowserCopy: boolean
): string {
    const folder = formatFolderLabel(folderName);
    if (reason === 'permission-needed') {
        return hasUsableBrowserCopy
            ? `This browser needs permission to access project folder ${folder}. Reconnect the folder to reopen it, or open the copy kept in this browser — nothing will be written to the folder until it is reconnected.`
            : `This browser needs permission to access project folder ${folder}. Reconnect the folder to reopen this project.`;
    }
    if (reason === 'folder-missing') {
        return hasUsableBrowserCopy
            ? `Project folder ${folder} could not be found or reached. Connect the drive or folder and reload, or open the copy kept in this browser — nothing will be written to the folder while it cannot be reached.`
            : `Project folder ${folder} could not be found or reached. Connect the drive or folder and reload to try again.`;
    }
    return hasUsableBrowserCopy
        ? `Project folder ${folder} could not be read or appears incomplete. Nothing is written to the folder while it cannot be read — you can open the copy kept in this browser instead.`
        : `Project folder ${folder} could not be read or appears incomplete.`;
}

async function inspectBrowserCopySafely(
    projectId: string
): Promise<{ status: 'unavailable' } | { status: 'usable'; projectName: string }> {
    try {
        return await inspectStoredProjectCopy(projectId, {
            maxSupportedDocumentVersion: CURRENT_PROJECT_VERSION,
        });
    } catch (error) {
        logger.warn('[resolveBootDirectory] Failed to inspect stored browser copy:', error);
        return { status: 'unavailable' };
    }
}

function resolveFailureProjectName(
    storedCopy: { status: 'unavailable' } | { status: 'usable'; projectName: string },
    projectId: string
): string {
    if (storedCopy.status === 'usable') {
        return storedCopy.projectName;
    }
    return (
        getRecentProjects().find((entry) => entry.projectId === projectId)?.name ??
        projectStore.value?.name ??
        'Untitled Project'
    );
}

async function handleBootDirectoryFailure(
    binding: ProjectDirectoryBinding,
    error: unknown,
    canActivate: () => boolean
): Promise<ResolveBootDirectoryResult> {
    if (!canActivate()) {
        return { status: 'aborted' };
    }
    if (isNewerProjectVersionError(error)) {
        throw error;
    }
    pendingStartupFolderBinding.set(binding);
    const reason = classifyStartupFolderFailureReason(error);
    const storedCopy = await inspectBrowserCopySafely(binding.projectId);
    if (!canActivate()) {
        return { status: 'aborted' };
    }
    const hasUsableBrowserCopy = storedCopy.status === 'usable';
    const projectName = resolveFailureProjectName(storedCopy, binding.projectId);
    const folderName = binding.root.name;
    reportProjectLoadFailure({
        message: buildStartupFolderFailureMessage(reason, folderName, hasUsableBrowserCopy),
        projectName,
        projectId: binding.projectId,
        startupFolder: {
            reason,
            folderName,
            hasUsableBrowserCopy,
        },
    });
    return { status: 'failed' };
}

/** Resolve the remembered startup project folder or publish a structured recovery failure when unreachable. */
export async function resolveBootDirectory({
    canActivate,
    permissionMode,
    requireDirectory = false,
    expectedProjectId,
}: {
    canActivate: () => boolean;
    permissionMode?: 'read' | 'readwrite';
    requireDirectory?: boolean;
    expectedProjectId?: string;
}): Promise<ResolveBootDirectoryResult> {
    if (typeof window.showDirectoryPicker !== 'function') {
        return requireDirectory ? { status: 'failed' } : { status: 'none' };
    }
    const binding = await projectDirectoryBinding.loadProjectDirectoryBinding('last');
    if (!binding || (expectedProjectId !== undefined && binding.projectId !== expectedProjectId)) {
        return requireDirectory ? { status: 'failed' } : { status: 'none' };
    }
    if (!canActivate()) {
        return { status: 'aborted' };
    }
    try {
        const directory = await prepareProjectDirectoryRead(
            binding,
            canActivate,
            permissionMode ? { permissionMode } : undefined
        );
        if (!canActivate()) {
            return { status: 'aborted' };
        }
        pendingStartupFolderBinding.clear();
        return { status: 'ready', binding, directory };
    } catch (error) {
        return handleBootDirectoryFailure(binding, error, canActivate);
    }
}
