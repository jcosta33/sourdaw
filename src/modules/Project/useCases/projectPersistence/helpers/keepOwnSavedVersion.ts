import { logger } from '#/infra/logger/appLogger';

import { createProjectId } from '../../../models/ProjectData';
import { readNamedProjectJson } from '../../../repositories/project/readNamedProjectJson';
import { writeNamedProjectJsonByKey } from '../../../repositories/project/writeNamedProjectJsonByKey';
import { addToRecentProjects } from '../../recentProjects/addToRecentProjects';
import { getProjectSnapshotKey } from '../getProjectSnapshotKey';

import { isHydratableProjectData, type HydratableProjectData } from './isHydratableProjectData';
import { normalizeLegacyProjectData } from './normalizeLegacyProjectData';

export type KeptOwnVersion =
    | { status: 'none' }
    | { status: 'kept'; name: string; copyName: string; copyKey: string; original: HydratableProjectData }
    | { status: 'failed' };

async function findUnusedCreatedAt(reserved: number): Promise<number> {
    let createdAt = Date.now();
    while (createdAt === reserved || (await readNamedProjectJson(getProjectSnapshotKey(createdAt))) !== null) {
        createdAt += 1;
    }
    return createdAt;
}

/**
 * A frozen buffer's embedded owner has to equal the snapshot's `createdAt`, and some buffer ids
 * encode the old one, so a copy under a new `createdAt` carries its embedded audio unowned.
 */
function withoutFreezeOwners(
    audioBuffers: HydratableProjectData['audioBuffers']
): HydratableProjectData['audioBuffers'] {
    if (!audioBuffers) {
        return audioBuffers;
    }
    return Object.fromEntries(
        Object.entries(audioBuffers).map(([bufferId, { freezeProjectId: _owner, ...buffer }]) => [bufferId, buffer])
    );
}

async function copySavedVersion(json: string, reservedCreatedAt: number): Promise<KeptOwnVersion> {
    const data = normalizeLegacyProjectData(JSON.parse(json));
    if (!isHydratableProjectData(data)) {
        return { status: 'failed' };
    }
    const createdAt = await findUnusedCreatedAt(reservedCreatedAt);
    const copyName = `${data.meta.name} (before joining)`;
    const copy: HydratableProjectData = {
        ...data,
        meta: { ...data.meta, name: copyName, createdAt, projectId: createProjectId() },
        audioBuffers: withoutFreezeOwners(data.audioBuffers),
    };
    const key = getProjectSnapshotKey(createdAt);
    await writeNamedProjectJsonByKey(key, JSON.stringify(copy));
    addToRecentProjects(copyName, key);
    return { status: 'kept', name: data.meta.name, copyName, copyKey: key, original: data };
}

/**
 * Move the saved version under a shared project's key out of the way before that project is
 * opened, because its first save writes the same key. The shared document has another format
 * until it is open, so every stored version is copied here; the caller compares the two once
 * the shared project is open and removes a copy that holds nothing different.
 */
export async function keepOwnSavedVersion(sharedCreatedAt: number): Promise<KeptOwnVersion> {
    try {
        const json = await readNamedProjectJson(getProjectSnapshotKey(sharedCreatedAt));
        if (json === null) {
            return { status: 'none' };
        }
        return await copySavedVersion(json, sharedCreatedAt);
    } catch (error) {
        logger.error(new Error('Your own saved version could not be copied before joining', { cause: error }));
        return { status: 'failed' };
    }
}
