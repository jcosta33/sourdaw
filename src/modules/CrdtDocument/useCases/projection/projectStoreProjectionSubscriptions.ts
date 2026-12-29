import { logger } from '#/infra/logger/appLogger';

type ProjectStoreProjectionListener = () => void;

const projectStoreProjectionListeners = new Set<ProjectStoreProjectionListener>();

/** Observe completion of a full projection from the current root into every project store. */
export function subscribeToProjectStoreProjections(listener: ProjectStoreProjectionListener): () => void {
    projectStoreProjectionListeners.add(listener);
    return () => {
        projectStoreProjectionListeners.delete(listener);
    };
}

/** Notify the live projection observers after every store slot has hydrated. */
export const projectStoreProjectionNotifications = {
    notify(): void {
        for (const listener of projectStoreProjectionListeners) {
            try {
                listener();
            } catch (error) {
                logger.warn('[CrdtDocument] Project store projection listener error:', error);
            }
        }
    },
};
