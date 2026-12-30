import { createStore } from '#/infra/store/createStore';

import type { NotificationAction, NotifyPayload } from '#/utils/Notification/notificationEventBus';

const HISTORY_LIMIT = 50;

type NotificationActionStatus = 'idle' | 'running' | 'success' | 'stale' | 'refused' | 'failed';

export type AppNotification = {
    id: string;
    message: string;
    level: 'warning' | 'error' | 'info' | 'success';
    timestamp: number;
    read: boolean;
    action?: NotificationAction;
    actionStatus: NotificationActionStatus;
    actionFeedback?: string;
};

// Queue and history share one atomic state so a deduplicated toast cannot
// accidentally append a duplicate history entry. Neither is persisted.
type NotificationState = {
    items: AppNotification[];
    history: AppNotification[];
};

export const EMPTY_NOTIFICATION_STATE: NotificationState = { items: [], history: [] };

export const notificationStore = createStore<NotificationState>({ initialData: EMPTY_NOTIFICATION_STATE });

/** Whether the notice still has an action that can be taken. */
export function isActionOffered({ action, actionStatus }: AppNotification): boolean {
    return action !== undefined && actionStatus !== 'success' && actionStatus !== 'stale';
}

/** An error, or a notice whose action can still be taken, waits for the musician to dismiss it. */
export function isStayingNotification(notification: AppNotification): boolean {
    return notification.level === 'error' || isActionOffered(notification);
}

/** Only what has to be seen now may cover a modal dialog. */
export function isShownOverDialog({ level }: AppNotification): boolean {
    return level === 'error' || level === 'warning';
}

export function countUnread(history: AppNotification[]): number {
    return history.filter((notification) => !notification.read).length;
}

function enqueueNotification(state: NotificationState, notification: AppNotification): NotificationState {
    const queued = state.items.find((existing) => existing.message === notification.message);
    const history = [notification, ...state.history].slice(0, HISTORY_LIMIT);
    if (!queued) {
        return { items: [...state.items, notification], history };
    }

    const items = state.items.map((existing) => (existing === queued ? notification : existing));
    // A repeat that has an action replaces the queued copy, whose action belongs to the earlier notice.
    if (notification.action) {
        return { items, history };
    }

    // A staying error is told again: the repeat takes the place of the queued copy and of its history entry.
    if (queued.level === 'error' && !queued.action) {
        const others = state.history.filter((entry) => entry.id !== queued.id);
        return { items, history: [notification, ...others].slice(0, HISTORY_LIMIT) };
    }
    return state;
}

function updateNotification(
    state: NotificationState,
    id: string,
    update: (entry: AppNotification) => AppNotification
): NotificationState {
    const apply = (entry: AppNotification): AppNotification => (entry.id === id ? update(entry) : entry);
    return { items: state.items.map(apply), history: state.history.map(apply) };
}

function removeFromQueue(state: NotificationState, id: string): NotificationState {
    return { ...state, items: state.items.filter((notification) => notification.id !== id) };
}

function acknowledgeAndRemoveFromQueue(state: NotificationState, id: string): NotificationState {
    const acknowledged = updateNotification(state, id, (entry) => ({ ...entry, read: true }));
    return removeFromQueue(acknowledged, id);
}

function removeNotification(state: NotificationState, id: string): NotificationState {
    return {
        items: removeFromQueue(state, id).items,
        history: state.history.filter((notification) => notification.id !== id),
    };
}

function commit(transition: (state: NotificationState) => NotificationState): void {
    notificationStore.update((state) => transition(state ?? EMPTY_NOTIFICATION_STATE));
}

export function receiveNotification({ message, level, action }: NotifyPayload): void {
    const notification: AppNotification = {
        id: `notif-${crypto.randomUUID()}`,
        message,
        level,
        timestamp: Date.now(),
        read: false,
        action,
        actionStatus: 'idle',
    };
    commit((state) => enqueueNotification(state, notification));
}

/** Closes the toast of a notice, which counts as having read it. */
export function dismissToast(id: string): void {
    commit((state) => acknowledgeAndRemoveFromQueue(state, id));
}

/** Drops the toast and leaves the unread history entry. */
export function expireNotification(id: string): void {
    commit((state) => removeFromQueue(state, id));
}

export function dismissNotification(id: string): void {
    commit((state) => removeNotification(state, id));
}

export function markAllNotificationsRead(): void {
    commit((state) => ({
        ...state,
        history: state.history.map((notification) => ({ ...notification, read: true })),
    }));
}

export function clearNotifications(): void {
    notificationStore.set(EMPTY_NOTIFICATION_STATE);
}

function recordActionStatus(
    id: string,
    actionStatus: NotificationActionStatus,
    actionFeedback: string | undefined
): void {
    commit((state) => updateNotification(state, id, (entry) => ({ ...entry, actionStatus, actionFeedback })));
}

function isStillValid(action: NotificationAction): boolean {
    try {
        return action.isValid();
    } catch {
        return false;
    }
}

async function executeAction(id: string, action: NotificationAction): Promise<void> {
    try {
        const result = await action.execute();
        if (result === false) {
            recordActionStatus(id, 'refused', action.refusedMessage ?? 'The action was refused.');
            return;
        }
        recordActionStatus(id, 'success', action.successMessage ?? `${action.label} completed.`);
    } catch {
        recordActionStatus(id, 'failed', action.failureMessage ?? 'The action failed. Try again.');
    }
}

export async function runNotificationAction(id: string): Promise<void> {
    const state = notificationStore.value ?? EMPTY_NOTIFICATION_STATE;
    // A queued notice can outlive its history entry, which the history limit drops.
    const notification = [...state.history, ...state.items].find((candidate) => candidate.id === id);
    const action = notification?.action;
    if (!notification || !action || notification.actionStatus === 'running') {
        return;
    }

    recordActionStatus(id, 'running', undefined);

    if (!isStillValid(action)) {
        recordActionStatus(id, 'stale', action.staleMessage ?? 'This action is no longer available.');
        return;
    }
    await executeAction(id, action);
}
