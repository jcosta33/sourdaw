import { logger } from '#/infra/logger/appLogger';

import { addToRecentProjects } from './addToRecentProjects';
import { getRecentProjects, recentProjectChanges, recentProjectsStorage } from './helpers';

/**
 * Take `key` out again, bringing back what the full list dropped to make room for it. Entries
 * added, moved or removed by anything else since then stay as they are.
 */
function discardEntry(key: string, dropped: ReturnType<typeof getRecentProjects>, limit: number): void {
    try {
        const current = getRecentProjects().filter((entry) => entry.key !== key);
        const missing = dropped.filter((entry) => !current.some((kept) => kept.key === entry.key));
        const room = Math.max(limit - current.length, 0);
        recentProjectsStorage.set([...current, ...missing.slice(0, room)]);
        recentProjectChanges.notify();
    } catch (error) {
        logger.warn(`Failed to remove from recent projects: ${String(error)}`);
    }
}

/** List a Recent entry that may be discarded again. Null when the entry could not be listed. */
export function addDiscardableRecentProject(name: string, key: string): (() => void) | null {
    const before = getRecentProjects();
    addToRecentProjects(name, key);
    const after = getRecentProjects();
    if (!after.some((entry) => entry.key === key)) {
        return null;
    }
    const dropped = before.filter((entry) => !after.some((kept) => kept.key === entry.key));
    return () => discardEntry(key, dropped, after.length);
}
