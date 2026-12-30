import { useEffect } from 'react';

import { useStore } from '#/infra/store/useStore';

import {
    type AppNotification,
    clearNotifications,
    countUnread,
    dismissNotification,
    dismissToast,
    EMPTY_NOTIFICATION_STATE,
    expireNotification,
    isShownOverDialog,
    isStayingNotification,
    markAllNotificationsRead,
    notificationStore,
    receiveNotification,
    runNotificationAction,
} from './notificationStore';
import { onNotification } from './onNotification';
import { useModalDialogOpen } from './useModalDialogOpen';

const EXPIRY_MS = 8000;

export function useNotificationQueue({ expiryPaused = false }: { expiryPaused?: boolean } = {}): {
    items: AppNotification[];
    /** The notice the toast shows: the first queued one that may show now. */
    current: AppNotification | undefined;
    /** Whether another queued notice may show once the current one is gone. */
    hasNext: boolean;
    history: AppNotification[];
    unreadCount: number;
    dismissCurrent: () => void;
    dismissNotification: (id: string) => void;
    markAllRead: () => void;
    runAction: (id: string) => Promise<void>;
} {
    const { items, history } = useStore(notificationStore, EMPTY_NOTIFICATION_STATE);
    const dialogOpen = useModalDialogOpen();
    const showable = dialogOpen ? items.filter(isShownOverDialog) : items;
    const current = showable[0];

    useEffect(() => {
        const unsubscribe = onNotification(receiveNotification);
        return () => {
            unsubscribe();
            clearNotifications();
        };
    }, []);

    // The 8s do not restart when a later notice arrives, and do not run while the shown one stays or is paused.
    const expiringId = current && !expiryPaused && !isStayingNotification(current) ? current.id : undefined;
    useEffect(() => {
        if (expiringId === undefined) {
            return undefined;
        }
        const timer = setTimeout(() => {
            expireNotification(expiringId);
        }, EXPIRY_MS);
        return () => clearTimeout(timer);
    }, [expiringId]);

    return {
        items,
        current,
        hasNext: showable.length > 1,
        history,
        unreadCount: countUnread(history),
        dismissCurrent: () => {
            if (current) {
                dismissToast(current.id);
            }
        },
        dismissNotification,
        markAllRead: markAllNotificationsRead,
        runAction: runNotificationAction,
    };
}
