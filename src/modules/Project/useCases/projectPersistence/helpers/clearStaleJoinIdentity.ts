import { logger } from '#/infra/logger/appLogger';

import {
    type PendingJoinIdentityCleanup,
    pendingJoinIdentityCleanupStore,
} from '../../../repositories/project/pendingJoinIdentityCleanupStore';
import { readNamedProjectJsonOrThrow } from '../../../repositories/project/readNamedProjectJsonOrThrow';
import { removeNamedProjectJsonByKey } from '../../../repositories/project/removeNamedProjectJsonByKey';
import { addToRecentProjects } from '../../recentProjects/addToRecentProjects';
import { getRecentProjects } from '../../recentProjects/helpers';
import { removeFromRecentProjects } from '../../recentProjects/removeFromRecentProjects';

import { type KeptOwnVersion } from './keepOwnSavedVersion';

type StoredProjectForCleanup = { ok: true; storedProjectId: string | undefined } | { ok: false };

type StaleRecentOwner = ReturnType<typeof getRecentProjects>[number];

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

async function readStoredProjectForCleanup(key: string): Promise<StoredProjectForCleanup> {
    try {
        return { ok: true, storedProjectId: readSnapshotProjectId(await readNamedProjectJsonOrThrow(key)) };
    } catch (error) {
        logger.error(
            new Error('The saved version from before joining could not be read for clearing', { cause: error })
        );
        return { ok: false };
    }
}

async function keptCopyStillExists(key: string): Promise<boolean> {
    return (await readNamedProjectJsonOrThrow(key)) !== null;
}

function staleRecentOwners(pending: PendingJoinIdentityCleanup): StaleRecentOwner[] {
    return getRecentProjects().filter(
        (entry) =>
            entry.key === pending.key && entry.projectId !== undefined && entry.projectId !== pending.openedProjectId
    );
}

function projectKeyHoldsAnotherProject(
    storedProjectId: string | undefined,
    pending: PendingJoinIdentityCleanup
): boolean {
    return (
        storedProjectId !== undefined &&
        storedProjectId !== pending.openedProjectId &&
        storedProjectId !== pending.staleProjectId
    );
}

function isStaleOwnSnapshot(pending: PendingJoinIdentityCleanup, storedProjectId: string | undefined): boolean {
    return pending.staleProjectId !== undefined && storedProjectId === pending.staleProjectId;
}

async function keptCopyAvailable(pending: PendingJoinIdentityCleanup): Promise<boolean> {
    const keptCopyKey = pending.keptCopyKey;
    if (keptCopyKey === null) {
        return true;
    }
    try {
        if (await keptCopyStillExists(keptCopyKey)) {
            return true;
        }
        logger.error(new Error('The kept version of the own project is no longer available'));
        return false;
    } catch (error) {
        logger.error(new Error('The kept version of the own project could not be read', { cause: error }));
        return false;
    }
}

async function removeStaleSnapshot(
    pending: PendingJoinIdentityCleanup,
    staleRecent: StaleRecentOwner | undefined
): Promise<boolean> {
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

/**
 * Remove the own project's saved identity under the shared project's key. A
 * Recent owner that names another project is stale even without a saved
 * snapshot; a snapshot is deleted only when it still names the stale own
 * project and the kept version (when needed) is verified to exist.
 */
async function clearStaleIdentity(pending: PendingJoinIdentityCleanup): Promise<boolean> {
    const stored = await readStoredProjectForCleanup(pending.key);
    if (!stored.ok) {
        return false;
    }
    if (projectKeyHoldsAnotherProject(stored.storedProjectId, pending)) {
        logger.error(new Error('The shared project key now holds another project; its snapshot was left alone'));
        return false;
    }

    const deletesStaleSnapshot = isStaleOwnSnapshot(pending, stored.storedProjectId);
    if (deletesStaleSnapshot && !(await keptCopyAvailable(pending))) {
        return false;
    }

    const staleRecent = staleRecentOwners(pending)[0];
    if (staleRecent && !removeFromRecentProjects(pending.key)) {
        logger.error(new Error('The stale Recent entry under the shared project key could not be removed'));
        return false;
    }

    if (!deletesStaleSnapshot) {
        return true;
    }
    return removeStaleSnapshot(pending, staleRecent);
}

async function clearStaleOwnIdentityAfterJoin({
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
        await pendingJoinIdentityCleanupStore.write(cleanup);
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
        await pendingJoinIdentityCleanupStore.remove(cleanup.key, cleanup.openedProjectId);
    } catch (error) {
        logger.error(new Error('The cleared own project identity record could not be removed', { cause: error }));
    }
    return true;
}

/** Retry a cleanup that has not completed, including after a reload or crash. */
async function retryStaleOwnIdentityCleanup({
    key,
    projectId,
}: {
    key: string;
    projectId: string | undefined;
}): Promise<boolean> {
    let pending: PendingJoinIdentityCleanup | null;
    try {
        pending = await pendingJoinIdentityCleanupStore.read(key, projectId);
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
        await pendingJoinIdentityCleanupStore.remove(key, projectId);
    } catch (error) {
        logger.error(new Error('The cleared own project identity record could not be removed', { cause: error }));
    }
    return true;
}

export const staleJoinIdentityCleanup = {
    clearAfterJoin: clearStaleOwnIdentityAfterJoin,
    retry: retryStaleOwnIdentityCleanup,
};
