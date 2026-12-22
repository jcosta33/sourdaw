import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { projectDirectoryBinding } from '../../../repositories/project/projectDirectoryBinding';
import { getRecentProjects } from '../../recentProjects/helpers';

const { detachProjectDirectoryLinks } = projectDirectoryBinding;

type DetachedSharedProjectFolder = {
    /** The name of the folder project the user had under this identity, otherwise null. */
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
    recentKey: string,
    sharedName: string
): Promise<DetachedSharedProjectFolder> {
    const links = await detachProjectDirectoryLinks(projectId, recentKey);
    // A full Recent list can drop the entry during the join's own save.
    const name = getRecentProjects().find((recent) => recent.key === recentKey)?.name ?? sharedName;

    async function restore(): Promise<void> {
        try {
            await links.restore();
        } catch (error) {
            logger.warn('Project folder link could not be restored:', error);
            if (!links.removedProjectLink) {
                return;
            }
            notifyUser(
                `The folder link of "${name}" could not be restored. Use Open Project Folder to open it again.`,
                'warning'
            );
        }
    }

    return { folderCopyName: links.removedProjectLink ? name : null, restore };
}
