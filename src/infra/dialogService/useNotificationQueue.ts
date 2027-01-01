import { useEffect, useLayoutEffect, useSyncExternalStore } from 'react';

import { useStore } from '#/infra/store/useStore';
import { isModalSurfaceOpen, subscribeToModalSurfaces } from '#/utils/UI/modalSurfaces';

import {
    type AppNotification,
    chooseShownNotification,
    clearNotifications,
    dismissToast,
    EMPTY_NOTIFICATION_STATE,
    expireNotification,
    findUnlisted,
    holdShownNotification,
    isShownOverDialog,
    isStayingNotification,
    notificationStore,
    receiveNotification,
} from './notificationStore';
import { onNotification } from './onNotification';
import { useModalDialogOpen } from './useModalDialogOpen';

const EXPIRY_MS = 8000;

/** `held` is true while the musician has the focus or the pointer on the toast. */
export function useNotificationQueue({ held = false }: { held?: boolean } = {}): {
    items: AppNotification[];
    /** The notice the toast shows, among those that may show now. */
    current: AppNotification | undefined;
    /** How many queued notices are behind the current one, leaving out those the open history lists. */
    waitingCount: number;
    /** Whether another queued notice may show once the current one is gone. */
    hasNext: boolean;
    dismissCurrent: () => void;
} {
    const state = useStore(notificationStore, EMPTY_NOTIFICATION_STATE);
    const { items, shownId } = state;
    const dialogOpen = useModalDialogOpen();
    const modalSurfaceOpen = useSyncExternalStore(subscribeToModalSurfaces, isModalSurfaceOpen);
    const unlisted = findUnlisted(state);
    const showable = dialogOpen || modalSurfaceOpen ? unlisted.filter(isShownOverDialog) : unlisted;
    const current = chooseShownNotification(showable, shownId, held);

    useEffect(() => {
        const unsubscribe = onNotification(receiveNotification);
        return () => {
            unsubscribe();
            clearNotifications();
        };
    }, []);

    // Recorded before the next paint, so that a later arrival finds this notice on screen.
    const currentId = current?.id;
    useLayoutEffect(() => {
        holdShownNotification(currentId);
    }, [currentId]);

    // The 8s restart when the shown notice is told again, but not when a later one arrives. They do not run
    // while the shown one stays or is held.
    const expiringId = current && !held && !isStayingNotification(current) ? current.id : undefined;
    const expiringTold = current?.told;
    useEffect(() => {
        if (expiringId === undefined) {
            return undefined;
        }
        const timer = setTimeout(() => {
            expireNotification(expiringId);
        }, EXPIRY_MS);
        return () => clearTimeout(timer);
    }, [expiringId, expiringTold]);

    return {
        items,
        current,
        waitingCount: unlisted.length - 1,
        hasNext: showable.length > 1,
        dismissCurrent: () => {
            if (current) {
                dismissToast(current.id);
            }
        },
    };
}
