import { logger } from '#/infra/logger/appLogger';

import { readNamedProjectJsonOrThrow } from '../../../repositories/project/readNamedProjectJsonOrThrow';
import { removeNamedProjectJsonByKey } from '../../../repositories/project/removeNamedProjectJsonByKey';
import { addToRecentProjects } from '../../recentProjects/addToRecentProjects';
import { getRecentProjects } from '../../recentProjects/helpers';
import { removeFromRecentProjects } from '../../recentProjects/removeFromRecentProjects';

import { type KeptOwnVersion } from './keepOwnSavedVersion';

type PendingStaleIdentity = {
    key: string;
    openedProjectId: string | undefined;
    staleProjectId: string;
    /** Null when the kept version held the same content as the opened project. */
    keptCopyKey: string | null;
};

const pendingStaleIdentities = new Map<string, PendingStaleIdentity>();

function pendingKey(key: string, openedProjectId: string | undefined): string {
    return `${key}\u0000${openedProjectId ?? ''}`;
}

function readSnapshotProjectId(raw: string | null): string | undefined {
    if (raw === null) {
        return undefined;
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || !('meta' in parsed)) {
        return undefined;
    }
    const meta = parsed.meta;
    if (typeof meta !== 'object' || meta === null || !('projectId' in meta)) {
        return undefined;
    }
    return typeof meta.projectId === 'string' && meta.projectId.length > 0 ? meta.projectId : undefined;
}

async function keptCopyStillExists(key: string): Promise<boolean> {
    return (await readNamedProjectJsonOrThrow(key)) !== null;
}

/**
 * Remove the saved identity of the own project that was kept under the shared
 * project's key. The caller has already kept a copy (or proved the content is
 * identical), so the old snapshot and its Recent owner can go; a legitimate
 * same-project Host entry and a legacy entry without a project id stay.
 */
async function clearStaleIdentity(pending: PendingStaleIdentity): Promise<boolean> {
    let storedProjectId: string | undefined;
    try {
        storedProjectId = readSnapshotProjectId(await readNamedProjectJsonOrThrow(pending.key));
    } catch (error) {
        logger.error(
            new Error('The saved version from before joining could not be read for clearing', { cause: error })
        );
        return false;
    }

    if (
        storedProjectId !== undefined &&
        storedProjectId !== pending.staleProjectId &&
        storedProjectId !== pending.openedProjectId
    ) {
        logger.error(new Error('The shared project key now holds another project; its snapshot was left alone'));
        return false;
    }

    if (storedProjectId === pending.staleProjectId && pending.keptCopyKey !== null) {
        try {
            if (!(await keptCopyStillExists(pending.keptCopyKey))) {
                logger.error(new Error('The kept version of the own project is no longer available'));
                return false;
            }
        } catch (error) {
            logger.error(new Error('The kept version of the own project could not be read', { cause: error }));
            return false;
        }
    }

    const staleRecent = getRecentProjects().find(
        (entry) =>
            entry.key === pending.key && entry.projectId !== undefined && entry.projectId !== pending.openedProjectId
    );
    if (staleRecent && !removeFromRecentProjects(pending.key)) {
        logger.error(new Error('The stale Recent entry under the shared project key could not be removed'));
        return false;
    }

    if (storedProjectId !== pending.staleProjectId) {
        return true;
    }

    try {
        await removeNamedProjectJsonByKey(pending.key);
        return true;
    } catch (error) {
        logger.error(new Error('The own saved version under the shared key could not be removed', { cause: error }));
        if (staleRecent) {
            const restored = addToRecentProjects(staleRecent.name, staleRecent.key, staleRecent.projectId);
            if (!restored) {
                logger.error(new Error('The stale Recent entry could not be put back after the snapshot refusal'));
            }
        }
        return false;
    }
}

export async function clearStaleOwnIdentityAfterJoin({
    sharedKey,
    kept,
    openedProjectId,
    keptCopyKey,
}: {
    sharedKey: string;
    kept: Extract<KeptOwnVersion, { status: 'kept' }>;
    openedProjectId: string | undefined;
    keptCopyKey: string | null;
}): Promise<boolean> {
    const staleProjectId = kept.original.meta.projectId;
    if (staleProjectId === undefined || staleProjectId === openedProjectId) {
        return true;
    }
    const pending: PendingStaleIdentity = { key: sharedKey, openedProjectId, staleProjectId, keptCopyKey };
    const cleared = await clearStaleIdentity(pending);
    const identity = pendingKey(sharedKey, openedProjectId);
    if (cleared) {
        pendingStaleIdentities.delete(identity);
    } else {
        pendingStaleIdentities.set(identity, pending);
    }
    return cleared;
}

/** Retry a cleanup whose storage write failed after the join had already switched. */
export async function retryStaleOwnIdentityCleanup({
    key,
    projectId,
}: {
    key: string;
    projectId: string | undefined;
}): Promise<boolean> {
    const identity = pendingKey(key, projectId);
    const pending = pendingStaleIdentities.get(identity);
    if (!pending) {
        return true;
    }
    const cleared = await clearStaleIdentity(pending);
    if (cleared) {
        pendingStaleIdentities.delete(identity);
    }
    return cleared;
}
