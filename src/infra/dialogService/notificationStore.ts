import { createStore } from '#/infra/store/createStore';

import type { NotificationAction, NotifyPayload } from '#/utils/Notification/notificationEventBus';

const HISTORY_LIMIT = 50;
/** A queued notice repeated within this long of its last telling belongs to the same burst. */
const RETELL_AFTER_MS = 8000;

type NotificationActionStatus = 'idle' | 'running' | 'success' | 'stale' | 'refused' | 'failed';

export type AppNotification = {
    id: string;
    message: string;
    level: 'warning' | 'error' | 'info' | 'success';
    timestamp: number;
    read: boolean;
    action?: NotificationAction;
    secondaryActions?: readonly NotificationAction[];
    actionStatus: NotificationActionStatus;
    runningActionIndex?: number;
    actionFeedback?: string;
    /** Counts the times the same queued notice was raised, so that each one is announced. */
    told: number;
};

/** What the history list can be narrowed to. */
export type SeverityFilter = AppNotification['level'] | 'all';

// Queue and history share one atomic state so a deduplicated toast cannot
// accidentally append a duplicate history entry. Neither is persisted.
type NotificationState = {
    items: AppNotification[];
    history: AppNotification[];
    /** The queued notice that is on screen. */
    shownId?: string;
    /** Stays true once the history is emptied, so that its window can still be opened. */
    hasHadNotice: boolean;
    /** The filter of the open history list. Absent while the list is closed. */
    listedFilter?: SeverityFilter;
};

export const EMPTY_NOTIFICATION_STATE: NotificationState = { items: [], history: [], hasHadNotice: false };

export const notificationStore = createStore<NotificationState>({ initialData: EMPTY_NOTIFICATION_STATE });

const supersededNotificationIds = new Set<string>();

function hasAnyAction(notification: Pick<AppNotification, 'action' | 'secondaryActions'>): boolean {
    return notification.action !== undefined || (notification.secondaryActions?.length ?? 0) > 0;
}

/** Whether the notice still has an action that can be taken. */
export function isActionOffered(notification: AppNotification): boolean {
    return (
        hasAnyAction(notification) && notification.actionStatus !== 'success' && notification.actionStatus !== 'stale'
    );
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

/** Whether a history list narrowed to this filter shows the notice. */
export function passesFilter({ level }: AppNotification, filter: SeverityFilter): boolean {
    return filter === 'all' || level === filter;
}

/** The queued notices that the open history does not list. */
export function findUnlisted({ items, history, listedFilter }: NotificationState): AppNotification[] {
    if (listedFilter === undefined) {
        return items;
    }
    const passing = history.filter((entry) => passesFilter(entry, listedFilter));
    const listed = new Set(passing.map((entry) => entry.id));
    return items.filter((item) => !listed.has(item.id));
}

/**
 * The notice the toast shows. The one on screen keeps it, except that a waiting error takes the screen
 * from a notice that is not an error and that the musician is not holding.
 */
export function chooseShownNotification(
    showable: AppNotification[],
    shownId: string | undefined,
    held: boolean
): AppNotification | undefined {
    const shown = showable.find((notification) => notification.id === shownId);
    if (shown && (held || shown.level === 'error')) {
        return shown;
    }
    return showable.find((notification) => notification.level === 'error') ?? shown ?? showable[0];
}

/** Puts a notice in a queued one's place, along with the screen if that one had it. */
function replaceQueued(
    state: NotificationState,
    queued: AppNotification,
    notification: AppNotification,
    history: AppNotification[]
): NotificationState {
    if (notification.id !== queued.id) {
        supersededNotificationIds.add(queued.id);
    }
    return {
        ...state,
        items: state.items.map((existing) => (existing === queued ? notification : existing)),
        history,
        shownId: state.shownId === queued.id ? notification.id : state.shownId,
    };
}

function enqueueNotification(state: NotificationState, notification: AppNotification): NotificationState {
    const queued = state.items.find(
        (existing) => existing.message === notification.message && existing.level === notification.level
    );
    const history = [notification, ...state.history];
    if (!queued) {
        return { ...state, items: [...state.items, notification], history };
    }
    // A repeat that has an action replaces the queued copy, whose action belongs to the earlier notice.
    if (hasAnyAction(notification)) {
        return replaceQueued(state, queued, notification, history);
    }
    if (isActionOffered(queued)) {
        return state;
    }
    // A finished offer stays in the history as it ended.
    if (hasAnyAction(queued)) {
        return replaceQueued(state, queued, notification, history);
    }
    if (notification.timestamp - queued.timestamp < RETELL_AFTER_MS) {
        return state;
    }
    // The same entry moves to the front, so that a control focused on it is not removed.
    const again = { ...queued, told: queued.told + 1, timestamp: notification.timestamp, read: false };
    const others = state.history.filter((entry) => entry.id !== queued.id);
    return replaceQueued(state, queued, again, [again, ...others]);
}

/**
 * What the open list is about to let go of was listed all the same, so it does not go back to a card. A
 * notice that stays is kept: once the list no longer shows it, its card is all that does.
 */
function dropListedPastLimit(state: NotificationState): NotificationState {
    const unlisted = findUnlisted({ ...state, history: state.history.slice(HISTORY_LIMIT) });
    const items = state.items.filter((item) => isStayingNotification(item) || unlisted.includes(item));
    return { ...state, items };
}

/**
 * Trims the history. While a queued notice stays, what waits behind it cannot drain, so a queued notice
 * the history lets go of is dropped too, unless it stays itself or is on screen.
 */
function applyHistoryLimit(state: NotificationState): NotificationState {
    const history = state.history.slice(0, HISTORY_LIMIT);
    if (!state.items.some(isStayingNotification)) {
        return { ...state, history };
    }
    const kept = new Set(history.map((entry) => entry.id));
    const items = state.items.filter(
        (item) => isStayingNotification(item) || item.id === state.shownId || kept.has(item.id)
    );
    return { ...state, items, history };
}

function updateNotification(
    state: NotificationState,
    id: string,
    update: (entry: AppNotification) => AppNotification
): NotificationState {
    const apply = (entry: AppNotification): AppNotification => (entry.id === id ? update(entry) : entry);
    return { ...state, items: state.items.map(apply), history: state.history.map(apply) };
}

function removeFromQueue(state: NotificationState, id: string): NotificationState {
    return { ...state, items: state.items.filter((notification) => notification.id !== id) };
}

function acknowledgeAndRemoveFromQueue(state: NotificationState, id: string): NotificationState {
    const acknowledged = updateNotification(state, id, (entry) => ({ ...entry, read: true }));
    return removeFromQueue(acknowledged, id);
}

function removeNotification(state: NotificationState, id: string): NotificationState {
    supersededNotificationIds.delete(id);
    return {
        ...removeFromQueue(state, id),
        history: state.history.filter((notification) => notification.id !== id),
    };
}

/** What the list showed has been seen, so it leaves the queue and counts as read. */
function leaveListedView(state: NotificationState): NotificationState {
    const { listedFilter } = state;
    if (listedFilter === undefined) {
        return state;
    }
    const history = state.history.map((entry) =>
        passesFilter(entry, listedFilter) ? { ...entry, read: true } : entry
    );
    return { ...state, items: findUnlisted(state), history };
}

function commit(transition: (state: NotificationState) => NotificationState): void {
    notificationStore.update((state) => transition(state ?? EMPTY_NOTIFICATION_STATE));
}

export function receiveNotification({ message, level, action, secondaryActions }: NotifyPayload): void {
    const notification: AppNotification = {
        id: `notif-${crypto.randomUUID()}`,
        message,
        level,
        timestamp: Date.now(),
        read: false,
        action,
        secondaryActions,
        actionStatus: 'idle',
        told: 1,
    };
    commit((state) => {
        const queued = dropListedPastLimit(enqueueNotification(state, notification));
        return { ...applyHistoryLimit(queued), hasHadNotice: true };
    });
}

/** Records the filter the open history list shows, or that the list has closed. */
export function showInHistory(listedFilter: SeverityFilter | undefined): void {
    commit((state) => ({ ...leaveListedView(state), listedFilter }));
}

/** Records which queued notice is on screen. */
export function holdShownNotification(id: string | undefined): void {
    if (notificationStore.value?.shownId !== id) {
        commit((state) => ({ ...state, shownId: id }));
    }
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
    supersededNotificationIds.clear();
    notificationStore.set(EMPTY_NOTIFICATION_STATE);
}

/**
 * An action can fail after its notice has left the queue, where nothing would show that it did. The notice
 * goes back in line, unread.
 */
function requeueUnread(state: NotificationState, id: string): NotificationState {
    const entry = state.history.find((candidate) => candidate.id === id);
    if (!entry || state.items.some((item) => item.id === id)) {
        return state;
    }
    const unread = { ...entry, read: false };
    const updated = updateNotification(state, id, () => unread);
    return { ...updated, items: [...updated.items, unread] };
}

function canRequeueFailedAction(state: NotificationState, id: string): boolean {
    const entry = state.history.find((candidate) => candidate.id === id);
    if (!entry || supersededNotificationIds.has(id)) {
        return false;
    }
    return !state.items.some((item) => item.message === entry.message && item.level === entry.level);
}

function recordActionStatus(
    id: string,
    actionStatus: NotificationActionStatus,
    actionFeedback: string | undefined,
    runningActionIndex?: number
): void {
    commit((state) => {
        const recorded = updateNotification(state, id, (entry) => ({
            ...entry,
            actionStatus,
            actionFeedback,
            runningActionIndex,
        }));
        if ((actionStatus === 'failed' || actionStatus === 'refused') && canRequeueFailedAction(recorded, id)) {
            return requeueUnread(recorded, id);
        }
        return recorded;
    });
}

function resolveActionAt(notification: AppNotification, actionIndex: number): NotificationAction | undefined {
    if (actionIndex === 0) {
        return notification.action;
    }
    if (actionIndex >= 1) {
        return notification.secondaryActions?.[actionIndex - 1];
    }
    return undefined;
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

export async function runNotificationAction(id: string, actionIndex = 0): Promise<void> {
    const state = notificationStore.value ?? EMPTY_NOTIFICATION_STATE;
    // A queued notice can outlive its history entry, which the history limit drops.
    const notification = [...state.history, ...state.items].find((candidate) => candidate.id === id);
    const action = notification ? resolveActionAt(notification, actionIndex) : undefined;
    if (!notification || !action || notification.actionStatus === 'running') {
        return;
    }

    recordActionStatus(id, 'running', undefined, actionIndex);

    if (!isStillValid(action)) {
        recordActionStatus(id, 'stale', action.staleMessage ?? 'This action is no longer available.');
        return;
    }
    await executeAction(id, action);
}
