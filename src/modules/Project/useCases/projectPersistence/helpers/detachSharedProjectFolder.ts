import { logger } from '#/infra/logger/appLogger';

import { projectDirectoryBinding } from '../../../repositories/project/projectDirectoryBinding';
import { getRecentProjects } from '../../recentProjects/helpers';

const { detachProjectDirectoryLinks } = projectDirectoryBinding;

type DetachedSharedProjectFolder = {
    /** The Recent name of the folder project the user had under this identity, otherwise null. */
    folderCopyName: string | null;
    /** Puts the links back when the shared project does not open after all. */
    restore: () => Promise<void>;
};

/**
 * Save finds a folder by project id and a Recent entry by its own key. A shared project can carry
 * the id and key of a project this browser already has in a folder, so its links go before it
 * opens. The folder itself is not touched.
 */
export async function detachSharedProjectFolder(
    projectId: string,
    recentKey: string
): Promise<DetachedSharedProjectFolder> {
    const links = await detachProjectDirectoryLinks(projectId, recentKey);
    const entry = getRecentProjects().find((recent) => recent.key === recentKey);

    async function restore(): Promise<void> {
        try {
            await links.restore();
        } catch (error) {
            logger.warn('Project folder link could not be restored:', error);
        }
    }

    return { folderCopyName: links.removedProjectLink ? (entry?.name ?? null) : null, restore };
}
