import { logger } from '#/infra/logger/appLogger';

import { projectDirectoryBinding } from '../../../repositories/project/projectDirectoryBinding';
import { projectStore } from '../../../stores/projectStore';
import { getProjectSnapshotKey } from '../getProjectSnapshotKey';

const {
    bindProjectDirectoryRoot,
    clearLastProjectDirectoryBinding,
    loadProjectDirectoryRoot,
    removeRecentProjectDirectoryBinding,
} = projectDirectoryBinding;

/**
 * Save finds a folder by project id and a Recent entry by its own key. A shared project can carry
 * the id and key of a project this browser already has in a folder, so both links go before it
 * opens. The folder itself is not touched.
 *
 * Returns what puts the links back when the shared project does not open after all.
 */
export async function detachSharedProjectFolder(projectId: string, recentKey: string): Promise<() => Promise<void>> {
    const open = projectStore.value;
    const openRoot = open?.projectId === projectId ? await loadProjectDirectoryRoot(projectId) : null;
    let restoreRecentLink = (): Promise<void> => Promise.resolve();

    async function restore(): Promise<void> {
        try {
            await restoreRecentLink();
            // Binding also names the folder the next start reopens, so only the project that
            // is still open may take it back.
            const current = projectStore.value;
            if (openRoot && current?.projectId === projectId) {
                await bindProjectDirectoryRoot(projectId, openRoot, getProjectSnapshotKey(current.createdAt));
            }
        } catch (error) {
            logger.warn('Project folder link could not be restored:', error);
        }
    }

    try {
        await clearLastProjectDirectoryBinding(projectId);
        restoreRecentLink = await removeRecentProjectDirectoryBinding(recentKey);
    } catch (error) {
        await restore();
        throw error;
    }
    return restore;
}
