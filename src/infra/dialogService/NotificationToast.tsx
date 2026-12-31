import { type ReactElement, useId, useState } from 'react';

import { AlertCircle, AlertTriangle, Bell, CheckCircle2, Info, type LucideIcon, X } from 'lucide-react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { cn } from '#/utils/Styles/cn';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

import { DIALOG_SERVICE_LAYER } from './dialogServiceLayer';
import { type AppNotification, useNotificationQueue } from './useNotificationQueue';

export { notifyUser } from '#/utils/Notification/notifyUser';

type SeverityFilter = AppNotification['level'] | 'all';

type NotificationHistoryProps = {
    history: AppNotification[];
    unreadCount: number;
    dismissNotification: (id: string) => void;
    markAllRead: () => void;
    runAction: (id: string) => Promise<void>;
};

type NotificationHistoryEntryProps = {
    entry: AppNotification;
    dismissNotification: (id: string) => void;
    runAction: (id: string) => Promise<void>;
};

/** A notice's action button and how running it went, for the toast and its History entry. */
const NotificationEntryAction = ({
    entry,
    runAction,
}: Pick<NotificationHistoryEntryProps, 'entry' | 'runAction'>): ReactElement => (
    <>
        {entry.action ? (
            <div className="mt-2">
                <Button
                    variant="default"
                    size="sm"
                    className="pointer-events-auto"
                    disabled={
                        entry.actionStatus === 'running' ||
                        entry.actionStatus === 'success' ||
                        entry.actionStatus === 'stale'
                    }
                    onClick={() => {
                        void runAction(entry.id);
                    }}
                >
                    {entry.actionStatus === 'running' ? (
                        <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>{`${entry.action.label}…`}</span>
                    ) : (
                        entry.action.label
                    )}
                </Button>
            </div>
        ) : null}
        {entry.actionFeedback ? (
            <p className="mt-1 text-[11px] text-muted-foreground" role="status">
                {entry.actionFeedback}
            </p>
        ) : null}
    </>
);

const NotificationHistoryEntry = ({
    entry,
    dismissNotification,
    runAction,
}: NotificationHistoryEntryProps): ReactElement => (
    <li aria-label={`${entry.level}: ${entry.message}`} className="border-b border-border-soft/50 p-3 last:border-b-0">
        <Row align="start" gap={2}>
            <div className="min-w-0 flex-1">
                <p className="text-xs capitalize text-muted-foreground">
                    {entry.level} · {new Date(entry.timestamp).toLocaleTimeString()}
                </p>
                <p className="mt-1 text-xs text-foreground">{entry.message}</p>
            </div>
            <Button
                variant="ghost"
                size="icon-xs"
                aria-label={`Dismiss ${entry.message}`}
                onClick={() => dismissNotification(entry.id)}
            >
                <X />
            </Button>
        </Row>
        <NotificationEntryAction entry={entry} runAction={runAction} />
    </li>
);

const NotificationHistory = ({
    history,
    unreadCount,
    dismissNotification,
    markAllRead,
    runAction,
}: NotificationHistoryProps): ReactElement | null => {
    const [filter, setFilter] = useState<SeverityFilter>('all');
    const severityId = useId();
    if (history.length === 0) {
        return null;
    }
    const visibleEntries = filter === 'all' ? history : history.filter((entry) => entry.level === filter);

    return (
        <div className={cn('fixed bottom-4 right-4', DIALOG_SERVICE_LAYER)}>
            <Popover
                onOpenChange={(open) => {
                    if (open) {
                        markAllRead();
                    }
                }}
            >
                <PopoverTrigger asChild>
                    <Button
                        variant="default"
                        size="sm"
                        aria-label={
                            unreadCount > 0 ? `Notification history, ${unreadCount} unread` : 'Notification history'
                        }
                    >
                        <Bell className="size-3.5" />
                        History
                        {unreadCount > 0 ? (
                            <span
                                aria-hidden="true"
                                className="min-w-4 rounded-full bg-[var(--color-accent-cyan)] px-1 text-center text-surface-default"
                            >
                                {unreadCount}
                            </span>
                        ) : null}
                    </Button>
                </PopoverTrigger>
                <PopoverContent
                    side="top"
                    align="end"
                    aria-label="Notification history"
                    className={cn('w-96 p-0', DIALOG_SERVICE_LAYER)}
                >
                    <div className="border-b border-border-soft p-3">
                        <h2 className="text-sm font-medium text-foreground">Notification history</h2>
                        <label
                            className="mt-2 flex items-center gap-2 text-xs text-muted-foreground"
                            htmlFor={severityId}
                        >
                            Severity
                            <DawCompactSelect
                                id={severityId}
                                aria-label="Filter notifications by severity"
                                value={filter}
                                onChange={(event) => setFilter(event.target.value as SeverityFilter)}
                            >
                                <option value="all">All</option>
                                <option value="info">Info</option>
                                <option value="success">Success</option>
                                <option value="warning">Warning</option>
                                <option value="error">Error</option>
                            </DawCompactSelect>
                        </label>
                    </div>
                    {visibleEntries.length > 0 ? (
                        <ul aria-label="Notifications" className="max-h-80 overflow-y-auto">
                            {visibleEntries.map((entry) => (
                                <NotificationHistoryEntry
                                    key={entry.id}
                                    entry={entry}
                                    dismissNotification={dismissNotification}
                                    runAction={runAction}
                                />
                            ))}
                        </ul>
                    ) : (
                        <p className="p-4 text-center text-xs text-muted-foreground">
                            No {filter} notifications in this session.
                        </p>
                    )}
                </PopoverContent>
            </Popover>
        </div>
    );
};

const LEVEL_ICON: Record<AppNotification['level'], { Icon: LucideIcon; className: string }> = {
    error: { Icon: AlertCircle, className: 'text-[var(--color-state-danger)]' },
    warning: { Icon: AlertTriangle, className: 'text-[var(--color-state-warning)]' },
    success: { Icon: CheckCircle2, className: 'text-[var(--color-state-success)]' },
    info: { Icon: Info, className: 'text-[var(--color-accent-cyan)]' },
};

const NotificationLevelIcon = ({ level }: { level: AppNotification['level'] }): ReactElement => {
    const { Icon, className } = LEVEL_ICON[level];
    return <Icon aria-hidden="true" className={cn('mt-0.5 size-4 shrink-0', className)} />;
};

const NotificationLiveRegions = ({ current }: { current: AppNotification | undefined }): ReactElement => (
    <>
        <div role="status" className="sr-only">
            {current?.level !== 'error' ? current?.message : null}
        </div>
        <div role="alert" className="sr-only">
            {current?.level === 'error' ? current.message : null}
        </div>
    </>
);

export const NotificationToast = (): ReactElement | null => {
    const { items, history, unreadCount, dismissCurrent, dismissNotification, markAllRead, runAction } =
        useNotificationQueue();
    const current = items[0];
    // Only the history copy of a notice follows how its action went.
    const currentEntry = history.find((entry) => entry.id === current?.id);
    // The sheet is solid for every level; the level only tints its edge.
    let levelEdge = '';
    if (current?.level === 'error') {
        levelEdge = 'outline-solid outline-1 -outline-offset-1 outline-[var(--color-state-danger)]/40';
    } else if (current?.level === 'warning') {
        levelEdge = 'outline-solid outline-1 -outline-offset-1 outline-[var(--color-state-warning)]/40';
    }

    return (
        <>
            <NotificationHistory
                history={history}
                unreadCount={unreadCount}
                dismissNotification={dismissNotification}
                markAllRead={markAllRead}
                runAction={runAction}
            />
            <NotificationLiveRegions current={current} />
            {current ? (
                <div
                    data-testid="notification-toast"
                    className={cn(
                        'daw-floating-surface pointer-events-none fixed bottom-16 left-1/2 w-80 max-w-[calc(100vw-2rem)] -translate-x-1/2 rounded-lg p-3 animate-in slide-in-from-bottom-2',
                        DIALOG_SERVICE_LAYER,
                        levelEdge
                    )}
                >
                    <Row align="start" gap={2}>
                        <NotificationLevelIcon level={current.level} />
                        <p aria-hidden="true" className="flex-1 text-xs text-foreground">
                            {current.message}
                        </p>
                        <Button
                            variant="ghost"
                            size="xs"
                            onClick={dismissCurrent}
                            aria-label="Dismiss notification"
                            className="pointer-events-auto"
                        >
                            <X className="size-3" />
                        </Button>
                    </Row>
                    {currentEntry ? <NotificationEntryAction entry={currentEntry} runAction={runAction} /> : null}
                    {items.length > 1 ? (
                        <p className="mt-1 text-[10px] text-muted-foreground">+{items.length - 1} more</p>
                    ) : null}
                </div>
            ) : null}
        </>
    );
};
