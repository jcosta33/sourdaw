import { inject } from '#/infra/di/inject';

import { NotificationEventBus, type NotificationAction, type NotifyPayload } from './notificationEventBus';

export const notifyUser = inject({ eventBus: NotificationEventBus })(
    ({ eventBus }) =>
        function notifyUser(
            message: string,
            level: 'info' | 'success' | 'warning' | 'error' = 'info',
            action?: NotificationAction,
            secondaryActions?: readonly NotificationAction[]
        ): void {
            const payload: NotifyPayload = { message, level, action };
            if (secondaryActions && secondaryActions.length > 0) {
                payload.secondaryActions = secondaryActions;
            }
            void eventBus.emit('ui.notify', payload);
        }
);
