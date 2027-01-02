import { type MouseEvent, type ReactElement } from 'react';

import { AlertTriangle, Loader2 } from 'lucide-react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import type {
    NewerVersionStoredProjectEntry,
    ReadableStoredProjectEntry,
    StoredProjectEntry,
    UnreadableStoredProjectEntry,
} from '../../useCases/recentProjects/listStoredProjects';

export type StoredProjectsListProps = {
    entries: readonly StoredProjectEntry[];
    loading: boolean;
    error: string | null;
    activeKey: string | null;
    activeProjectId?: string;
    openingKey: string | null;
    onSelect: (entry: ReadableStoredProjectEntry, options?: { shiftKey: boolean }) => void;
    onRetry: () => void;
};

const formatRelativeTime = (timestamp: number): string => {
    const diff = Date.now() - timestamp;
    const seconds = Math.floor(diff / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);

    if (seconds < 60) {
        return 'just now';
    }
    if (minutes < 60) {
        return `${String(minutes)}m ago`;
    }
    if (hours < 24) {
        return `${String(hours)}h ago`;
    }
    if (days < 7) {
        return `${String(days)}d ago`;
    }
    return new Date(timestamp).toLocaleDateString();
};

const isActiveEntry = (
    entry: ReadableStoredProjectEntry,
    activeKey: string | null,
    activeProjectId: string | undefined
): boolean => {
    if (activeKey === null || entry.key !== activeKey) {
        return false;
    }
    if (entry.projectId !== undefined) {
        return activeProjectId === entry.projectId;
    }
    return true;
};

const NoticeStoredProjectRow = ({
    entry,
}: {
    entry: NewerVersionStoredProjectEntry | UnreadableStoredProjectEntry;
}): ReactElement => (
    <li className="flex items-start gap-4 px-2">
        <span className="min-w-0 flex-1 py-[7px] text-[13px] leading-[18px] break-words text-text-secondary">
            {entry.label}
        </span>
        <Row as="span" gap={1.5} shrink={false} className="h-8 text-caption text-state-warning">
            <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
            {entry.status === 'newer-version' ? 'Requires newer Sourdaw' : 'Unreadable'}
        </Row>
    </li>
);

type ReadableStoredProjectRowProps = {
    entry: ReadableStoredProjectEntry;
    isOpen: boolean;
    openingKey: string | null;
    onSelect: (entry: ReadableStoredProjectEntry, options?: { shiftKey: boolean }) => void;
};

const ReadableStoredProjectRow = ({
    entry,
    isOpen,
    openingKey,
    onSelect,
}: ReadableStoredProjectRowProps): ReactElement => {
    const isOpening = openingKey === entry.key;
    const isWaiting = openingKey !== null && !isOpening;

    const handleClick = (event: MouseEvent<HTMLButtonElement>): void => {
        if (openingKey === null) {
            onSelect(entry, { shiftKey: event.shiftKey });
        }
    };

    return (
        <li>
            <Button
                variant="row"
                size="sm"
                type="button"
                className="group"
                disabled={isWaiting}
                // The opening row keeps focus: a focused button that becomes `disabled` drops it to the page.
                aria-disabled={isOpening}
                aria-busy={isOpening}
                aria-current={isOpen ? 'true' : undefined}
                onClick={handleClick}
            >
                {/* The mark, the spinner and the time stay on the first line of a name that wraps. */}
                <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                    <span className="flex min-w-0 flex-1 items-baseline gap-2">
                        {/* The open project is the chosen row, and a row that waits keeps the key's own tone. */}
                        <span
                            className={cn(
                                'min-w-0 py-[5px] text-[13px] leading-[18px] break-words',
                                !isOpen &&
                                    'group-enabled:text-text-name group-enabled:group-hover:text-foreground group-focus-visible:text-foreground'
                            )}
                        >
                            {entry.name}
                        </span>
                        {isOpen ? <span className="shrink-0 text-caption">Open</span> : null}
                    </span>
                    {isOpening ? (
                        <Loader2
                            className="mt-[7px] size-3.5 shrink-0 animate-spin self-start motion-reduce:animate-none"
                            aria-hidden="true"
                        />
                    ) : null}
                    <span
                        className={cn(
                            'shrink-0 text-caption whitespace-nowrap text-text-tertiary',
                            // The time is not the row's name, so it keeps its own colour while the row waits.
                            isWaiting && 'text-text-tertiary! forced-colors:text-[CanvasText]!'
                        )}
                    >
                        {formatRelativeTime(entry.updatedAt)}
                    </span>
                </span>
            </Button>
        </li>
    );
};

const StoredProjectsError = ({ message, onRetry }: { message: string; onRetry: () => void }): ReactElement => (
    <Stack align="start" gap={3} role="alert">
        <Row align="start" gap={2} className="text-dense leading-4 text-state-danger">
            <AlertTriangle className="mt-px size-3.5 shrink-0" aria-hidden="true" />
            <span>{message}</span>
        </Row>
        <Button variant="default" size="sm" type="button" onClick={onRetry}>
            Retry
        </Button>
    </Stack>
);

export const StoredProjectsList = ({
    entries,
    loading,
    error,
    activeKey,
    activeProjectId,
    openingKey,
    onSelect,
    onRetry,
}: StoredProjectsListProps): ReactElement => {
    if (loading) {
        return (
            <Row
                gap={2}
                role="status"
                aria-live="polite"
                aria-busy="true"
                className="min-h-8 text-caption text-text-tertiary"
            >
                <Loader2 className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                <span>Loading stored projects…</span>
            </Row>
        );
    }

    if (error !== null) {
        return <StoredProjectsError message={error} onRetry={onRetry} />;
    }

    if (entries.length === 0) {
        return <p className="text-caption leading-8 text-text-tertiary">No stored projects found.</p>;
    }

    // The rows' own side padding hangs outside the column, so their text shares its left edge.
    return (
        <ul
            aria-label="All stored projects"
            className="-mx-2 flex max-h-[60vh] min-h-0 flex-col overflow-y-auto overscroll-contain"
        >
            {entries.map((entry) =>
                entry.status === 'readable' ? (
                    <ReadableStoredProjectRow
                        key={entry.key}
                        entry={entry}
                        isOpen={isActiveEntry(entry, activeKey, activeProjectId)}
                        openingKey={openingKey}
                        onSelect={onSelect}
                    />
                ) : (
                    <NoticeStoredProjectRow key={entry.key} entry={entry} />
                )
            )}
        </ul>
    );
};
