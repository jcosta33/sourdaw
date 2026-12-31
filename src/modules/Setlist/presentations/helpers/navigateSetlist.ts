import { notifyUser } from '#/utils/Notification/notifyUser';

export const navigateSetlist = (action: () => Promise<void>): void => {
    void action().catch((error: unknown) => {
        notifyUser(error instanceof Error ? error.message : 'Setlist navigation failed', 'error');
    });
};
