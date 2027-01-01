import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';

import { getRecentProjects, recentProjectChanges, recentProjectsStorage } from './helpers';

const MAX_RECENT = 10;

export const addToRecentProjects = inject({ logger })(
    ({ logger }) =>
        function addToRecentProjects(name: string, key: string, projectId?: string): boolean {
            try {
                const entries = getRecentProjects().filter((event) => event.key !== key);
                const entry = { name, key, updatedAt: Date.now() };
                if (typeof projectId === 'string' && projectId.length > 0) {
                    entries.unshift({ ...entry, projectId });
                } else {
                    entries.unshift(entry);
                }
                recentProjectsStorage.set(entries.slice(0, MAX_RECENT));
                recentProjectChanges.notify();
                return true;
            } catch (error) {
                logger.warn(`Failed to update recent projects: ${error}`);
                return false;
            }
        }
);
