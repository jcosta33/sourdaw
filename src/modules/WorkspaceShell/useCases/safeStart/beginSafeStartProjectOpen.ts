import { logger } from '#/infra/logger/appLogger';

import { safeStartDesktop } from '../../repositories/safeStartDesktop';

const MAX_SAFE_START_STRING_LENGTH = 512;

function normalizeField(value: string | undefined): string | undefined {
    if (value === undefined) {
        return undefined;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) {
        return undefined;
    }
    return trimmed.slice(0, MAX_SAFE_START_STRING_LENGTH);
}

/** Write the on-disk project-open marker before loading a project and its audio strips. */
export async function beginSafeStartProjectOpen(input?: {
    projectId?: string;
    projectName?: string;
}): Promise<void> {
    const desktop = safeStartDesktop();
    if (!desktop) {
        return;
    }
    const projectId = normalizeField(input?.projectId);
    const projectName = normalizeField(input?.projectName);
    let payload: { projectId?: string; projectName?: string } | undefined;
    if (projectId !== undefined || projectName !== undefined) {
        payload = {};
        if (projectId !== undefined) {
            payload.projectId = projectId;
        }
        if (projectName !== undefined) {
            payload.projectName = projectName;
        }
    }
    try {
        await desktop.beginProjectOpen(payload);
    } catch (error) {
        logger.warn('Failed to write safe-start project-open marker:', error);
    }
}
