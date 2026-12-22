import { logger } from '#/infra/logger/appLogger';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { canonicalJson } from '#/utils/canonicalDigest';

import { type ProjectData } from '../../../models/ProjectData';
import { buildProjectData } from '../fileIO/buildProjectData';

import { type HydratableProjectData } from './isHydratableProjectData';

/**
 * Left out: identity (`projectId`, `createdAt`), the save time (`updatedAt`) and embedded
 * audio, which named saves do not carry and whose buffers the clips already name.
 */
function projectContent({ audioBuffers: _audio, meta, ...content }: ProjectData | HydratableProjectData): string {
    const { projectId: _projectId, createdAt: _createdAt, updatedAt: _updatedAt, ...namedMeta } = meta;
    // Through JSON first, as a stored snapshot has been: it drops keys that hold `undefined`.
    const serialized: unknown = JSON.parse(JSON.stringify({ ...content, meta: namedMeta }));
    return canonicalJson(serialized);
}

/** Whether the open project holds what a stored snapshot holds. Anything that cannot be told is a difference. */
export async function isSameAsOpenProject(stored: HydratableProjectData): Promise<boolean> {
    try {
        // Naming the revision keeps the builder from writing the live arrangement back first.
        flushAutomergeStorageWrites();
        const open = await buildProjectData({ preparedRevision: captureProjectRevision() });
        return open !== null && projectContent(open.data) === projectContent(stored);
    } catch (error) {
        logger.warn('[openSharedProject] The kept copy could not be compared with the shared project:', error);
        return false;
    }
}
