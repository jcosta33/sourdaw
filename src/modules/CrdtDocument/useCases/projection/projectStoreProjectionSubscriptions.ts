import { logger } from '#/infra/logger/appLogger';

type ProjectStoreProjectionListener = () => void;

const projectStoreProjectionListeners = new Set<ProjectStoreProjectionListener>();

/** Observe completion of a full projection, or of a reset to the replacement root's default stores. */
export function subscribeToProjectStoreProjections(listener: ProjectStoreProjectionListener): () => void {
    projectStoreProjectionListeners.add(listener);
    return () => {
        projectStoreProjectionListeners.delete(listener);
    };
}

/** Notify live observers after every store slot has hydrated or reset for the current root. */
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
