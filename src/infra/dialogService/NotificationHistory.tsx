import { type ReactElement, type Ref, useLayoutEffect, useRef, useState } from 'react';

import { X } from 'lucide-react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { Button } from '#/components/ui/button';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { useStore } from '#/infra/store/useStore';
import { cn } from '#/utils/Styles/cn';

import { NOTICE_LAYER } from './dialogServiceLayer';
import { NoticeRow } from './NoticeRow';
import {
    type AppNotification,
    countUnread,
    dismissNotification,
    EMPTY_NOTIFICATION_STATE,
    markAllNotificationsRead,
    notificationStore,
    passesFilter,
    type SeverityFilter,
    showInHistory,
} from './notificationStore';

type NotificationHistoryProps = {
    /** The control that opens the window. It takes the label as its words. */
    renderTrigger: (label: string) => ReactElement;
};

type NotificationHistoryHeaderProps = {
    filter: SeverityFilter;
    filterRef: Ref<HTMLSelectElement>;
    onFilterChange: (filter: SeverityFilter) => void;
    onClose: () => void;
};

type NotificationHistoryListProps = {
    entries: AppNotification[];
    /** Takes the focus when the last listed entry is dismissed. */
    onListEmptied: () => void;
};

const SEVERITY_LABELS: Record<SeverityFilter, string> = {
    all: 'All',
    info: 'Info',
    success: 'Success',
    warning: 'Warning',
    error: 'Error',
};

const SEVERITY_FILTERS = ['all', 'info', 'success', 'warning', 'error'] as const;

/** The window opens where the toast stands, not above the control that opens it. */
const NOTICE_CORNER = {
    current: {
        getBoundingClientRect: (): DOMRect => new DOMRect(window.innerWidth - 12, window.innerHeight - 38, 0, 0),
    },
};

const describeUnread = (unreadCount: number): string => {
    if (unreadCount === 0) {
        return 'Notices';
    }
    return unreadCount === 1 ? '1 new notice' : `${unreadCount} new notices`;
};

const formatTime = (timestamp: number): string =>
    new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** The toast stands beside the window, so working with it is not leaving the window. */
const keepOpenForToast = (event: { target: EventTarget | null; preventDefault: () => void }): void => {
    if (event.target instanceof Element && event.target.closest('[data-notice-toast]')) {
        event.preventDefault();
    }
};

const NotificationHistoryHeader = ({
    filter,
    filterRef,
    onFilterChange,
    onClose,
}: NotificationHistoryHeaderProps): ReactElement => (
    <div className="flex h-12 shrink-0 items-center gap-0.5 pr-[9px] pl-4">
        <h2 className="flex-1 text-base leading-5 text-foreground">Notices</h2>
        <DawCompactSelect
            ref={filterRef}
            aria-label="Filter notifications by severity"
            className="mr-1.5 h-[26px] w-[92px]"
            value={filter}
            onChange={(event) => {
                const chosen = SEVERITY_FILTERS.find((option) => option === event.target.value);
                if (chosen) {
                    onFilterChange(chosen);
                }
            }}
        >
            {SEVERITY_FILTERS.map((option) => (
                <option key={option} value={option}>
                    {SEVERITY_LABELS[option]}
                </option>
            ))}
        </DawCompactSelect>
        <Button
            variant="ghost"
            size="icon-sm"
            className="text-text-tertiary"
            aria-label="Close notices"
            onClick={onClose}
        >
            <X className="size-3.5" aria-hidden="true" />
        </Button>
    </div>
);

const NotificationHistoryList = ({ entries, onListEmptied }: NotificationHistoryListProps): ReactElement => {
    const listRef = useRef<HTMLUListElement>(null);

    const dismiss = (id: string, index: number): void => {
        const neighbour = entries[index + 1] ?? entries[index - 1];
        if (neighbour) {
            listRef.current?.querySelector<HTMLButtonElement>(`[data-notice-dismiss="${neighbour.id}"]`)?.focus();
        } else {
            onListEmptied();
        }
        dismissNotification(id);
    };

    return (
        <ul ref={listRef} aria-label="Notifications" className="min-h-0 overflow-y-auto">
            {entries.map((entry, index) => (
                <li
                    key={entry.id}
                    aria-label={`${entry.level}: ${entry.message}`}
                    className="border-t border-border-soft first:border-t-0"
                >
                    <NoticeRow
                        notice={entry}
                        dismissLabel={`Dismiss ${entry.message}`}
                        dismissMarker={entry.id}
                        onDismiss={() => dismiss(entry.id, index)}
                    >
                        <p className="break-words text-foreground">{entry.message}</p>
                        <p className="mt-0.5 text-caption leading-[15px] text-text-tertiary">
                            {SEVERITY_LABELS[entry.level]}, {formatTime(entry.timestamp)}
                        </p>
                    </NoticeRow>
                </li>
            ))}
        </ul>
    );
};

/** The session's notices. There is nothing to open until there has been one. */
export const NotificationHistory = ({ renderTrigger }: NotificationHistoryProps): ReactElement | null => {
    const { history, hasHadNotice } = useStore(notificationStore, EMPTY_NOTIFICATION_STATE);
    const [open, setOpen] = useState(false);
    const [filter, setFilter] = useState<SeverityFilter>('all');
    const filterRef = useRef<HTMLSelectElement>(null);

    // Told before the next paint, so that the window never stands beside a card for a notice it lists. The
    // cleanup covers every way of leaving a view, an unmount included.
    useLayoutEffect(() => {
        if (!open) {
            return undefined;
        }
        showInHistory(filter);
        return () => showInHistory(undefined);
    }, [open, filter]);

    if (!hasHadNotice) {
        return null;
    }
    const visibleEntries = history.filter((entry) => passesFilter(entry, filter));
    // What the open window lists is being looked at, so only the rest can be new.
    const unseenEntries = open ? history.filter((entry) => !passesFilter(entry, filter)) : history;
    const emptyText =
        filter === 'all' ? 'No notifications in this session.' : `No ${filter} notifications in this session.`;

    const changeOpen = (nextOpen: boolean): void => {
        if (nextOpen) {
            markAllNotificationsRead();
        }
        setOpen(nextOpen);
    };

    return (
        <Popover open={open} onOpenChange={changeOpen}>
            <PopoverAnchor virtualRef={NOTICE_CORNER} />
            <PopoverTrigger asChild>{renderTrigger(describeUnread(countUnread(unseenEntries)))}</PopoverTrigger>
            <PopoverContent
                side="top"
                align="end"
                sideOffset={0}
                aria-label="Notices"
                data-bottom-right-window=""
                className={cn(
                    'flex max-h-[min(36rem,var(--radix-popover-content-available-height))] w-80 flex-col overflow-hidden rounded-[6px] p-0',
                    NOTICE_LAYER
                )}
                onOpenAutoFocus={(event) => {
                    event.preventDefault();
                    filterRef.current?.focus();
                }}
                onInteractOutside={keepOpenForToast}
            >
                <NotificationHistoryHeader
                    filter={filter}
                    filterRef={filterRef}
                    onFilterChange={setFilter}
                    onClose={() => setOpen(false)}
                />
                {visibleEntries.length > 0 ? (
                    <NotificationHistoryList
                        entries={visibleEntries}
                        onListEmptied={() => filterRef.current?.focus()}
                    />
                ) : (
                    <p className="px-4 pt-1 pb-4 text-xs text-text-tertiary">{emptyText}</p>
                )}
            </PopoverContent>
        </Popover>
    );
};
