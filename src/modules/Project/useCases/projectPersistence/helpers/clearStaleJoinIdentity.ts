import { logger } from '#/infra/logger/appLogger';

import {
    readPendingJoinIdentityCleanup,
    removePendingJoinIdentityCleanup,
    type PendingJoinIdentityCleanup,
    writePendingJoinIdentityCleanup,
} from '../../../repositories/project/pendingJoinIdentityCleanupStore';
import { readNamedProjectJsonOrThrow } from '../../../repositories/project/readNamedProjectJsonOrThrow';
import { removeNamedProjectJsonByKey } from '../../../repositories/project/removeNamedProjectJsonByKey';
import { addToRecentProjects } from '../../recentProjects/addToRecentProjects';
import { getRecentProjects } from '../../recentProjects/helpers';
import { removeFromRecentProjects } from '../../recentProjects/removeFromRecentProjects';

import { type KeptOwnVersion } from './keepOwnSavedVersion';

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

function staleRecentOwners(pending: PendingJoinIdentityCleanup) {
    return getRecentProjects().filter(
        (entry) =>
            entry.key === pending.key && entry.projectId !== undefined && entry.projectId !== pending.openedProjectId
    );
}

/**
 * Remove the own project's saved identity under the shared project's key. A
 * Recent owner that names another project is stale even without a saved
 * snapshot; a snapshot is deleted only when it still names the stale own
 * project and the kept version (when needed) is verified to exist.
 */
async function clearStaleIdentity(pending: PendingJoinIdentityCleanup): Promise<boolean> {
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
        storedProjectId !== pending.openedProjectId &&
        storedProjectId !== pending.staleProjectId
    ) {
        logger.error(new Error('The shared project key now holds another project; its snapshot was left alone'));
        return false;
    }

    const deletesStaleSnapshot = pending.staleProjectId !== undefined && storedProjectId === pending.staleProjectId;
    if (deletesStaleSnapshot && pending.keptCopyKey !== null) {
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

    const staleRecent = staleRecentOwners(pending)[0];
    if (staleRecent && !removeFromRecentProjects(pending.key)) {
        logger.error(new Error('The stale Recent entry under the shared project key could not be removed'));
        return false;
    }

    if (!deletesStaleSnapshot) {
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
    kept: KeptOwnVersion;
    openedProjectId: string | undefined;
    keptCopyKey: string | null;
}): Promise<boolean> {
    const keptProjectId = kept.status === 'kept' ? kept.original.meta.projectId : undefined;
    const staleProjectId = keptProjectId !== undefined && keptProjectId !== openedProjectId ? keptProjectId : undefined;
    const cleanup: PendingJoinIdentityCleanup = {
        key: sharedKey,
        openedProjectId,
        staleProjectId,
        keptCopyKey: staleProjectId === undefined ? null : keptCopyKey,
    };
    if (staleProjectId === undefined && staleRecentOwners(cleanup).length === 0) {
        return true;
    }

    try {
        await writePendingJoinIdentityCleanup(cleanup);
    } catch (error) {
        logger.error(
            new Error('The stale own project identity could not be recorded before clearing it', { cause: error })
        );
        return false;
    }

    const cleared = await clearStaleIdentity(cleanup);
    if (!cleared) {
        return false;
    }
    try {
        await removePendingJoinIdentityCleanup(cleanup.key, cleanup.openedProjectId);
    } catch (error) {
        logger.error(new Error('The cleared own project identity record could not be removed', { cause: error }));
    }
    return true;
}

/** Retry a cleanup that has not completed, including after a reload or crash. */
export async function retryStaleOwnIdentityCleanup({
    key,
    projectId,
}: {
    key: string;
    projectId: string | undefined;
}): Promise<boolean> {
    let pending: PendingJoinIdentityCleanup | null;
    try {
        pending = await readPendingJoinIdentityCleanup(key, projectId);
    } catch (error) {
        logger.error(new Error('The pending own project identity cleanup could not be read', { cause: error }));
        return false;
    }
    if (pending === null) {
        return true;
    }

    const cleared = await clearStaleIdentity(pending);
    if (!cleared) {
        return false;
    }
    try {
        await removePendingJoinIdentityCleanup(key, projectId);
    } catch (error) {
        logger.error(new Error('The cleared own project identity record could not be removed', { cause: error }));
    }
    return true;
}
