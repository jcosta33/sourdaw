import { type ReactElement } from 'react';

import { AlertTriangle, Clock, FolderOpen, Loader2 } from 'lucide-react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import type {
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
    onSelect: (entry: ReadableStoredProjectEntry) => void;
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

const UnreadableStoredProjectRow = ({ entry }: { entry: UnreadableStoredProjectEntry }): ReactElement => (
    <li className="flex items-start gap-3 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2.5 text-left">
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-state-warning" aria-hidden="true" />
        <div className="min-w-0 flex-1">
            <Row gap={2} className="min-w-0">
                <span className="truncate text-xs font-medium text-foreground">{entry.label}</span>
                <span className="shrink-0 rounded-sm border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-state-warning">
                    Unreadable
                </span>
            </Row>
            <p className="mt-0.5 text-[10px] text-muted-foreground">This stored project could not be read.</p>
        </div>
    </li>
);

type ReadableStoredProjectRowProps = {
    entry: ReadableStoredProjectEntry;
    isOpen: boolean;
    openingKey: string | null;
    onSelect: (entry: ReadableStoredProjectEntry) => void;
};

const ReadableStoredProjectRow = ({
    entry,
    isOpen,
    openingKey,
    onSelect,
}: ReadableStoredProjectRowProps): ReactElement => {
    const isOpening = openingKey === entry.key;

    return (
        <li>
            <Button
                variant="bare"
                size="bare"
                type="button"
                disabled={openingKey !== null}
                aria-busy={isOpening}
                onClick={() => onSelect(entry)}
                className={cn(
                    'flex w-full cursor-pointer items-center gap-3 rounded-md border border-border/70 bg-surface-base/40 px-3 py-2.5 text-left transition-colors',
                    'hover:border-border hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                    'disabled:cursor-not-allowed disabled:opacity-60',
                    isOpen ? 'border-lit/40 bg-lit/5' : ''
                )}
            >
                {isOpening ? (
                    <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
                ) : (
                    <FolderOpen className="size-4 shrink-0 text-[var(--color-accent-orange)]/80" aria-hidden="true" />
                )}
                <div className="min-w-0 flex-1">
                    <Row gap={2} className="min-w-0">
                        <span className="truncate text-xs font-medium text-foreground">{entry.name}</span>
                        {isOpen ? (
                            <span className="shrink-0 rounded-sm border border-lit/40 bg-lit/10 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-lit">
                                Open
                            </span>
                        ) : null}
                    </Row>
                    <Row gap={1} className="mt-0.5 text-[10px] text-muted-foreground/70">
                        <Clock className="size-2.5 shrink-0" aria-hidden="true" />
                        <span>{formatRelativeTime(entry.updatedAt)}</span>
                    </Row>
                </div>
            </Button>
        </li>
    );
};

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
                justify="center"
                gap={2}
                role="status"
                aria-live="polite"
                aria-busy="true"
                className="py-10 text-xs text-muted-foreground"
            >
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                <span>Loading stored projects…</span>
            </Row>
        );
    }

    if (error !== null) {
        return (
            <Stack
                align="center"
                gap={3}
                role="alert"
                className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-6 text-center"
            >
                <Row gap={2} className="text-xs text-destructive">
                    <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
                    <span>{error}</span>
                </Row>
                <Button variant="default" size="sm" type="button" onClick={onRetry}>
                    Retry
                </Button>
            </Stack>
        );
    }

    if (entries.length === 0) {
        return (
            <div className="rounded-md border border-border/60 bg-surface-base/40 px-4 py-10 text-center text-xs text-muted-foreground">
                No stored projects found.
            </div>
        );
    }

    return (
        <ul
            aria-label="All stored projects"
            className="max-h-[60vh] space-y-1.5 overflow-y-auto overscroll-contain pr-1"
        >
            {entries.map((entry) =>
                entry.status === 'unreadable' ? (
                    <UnreadableStoredProjectRow key={entry.key} entry={entry} />
                ) : (
                    <ReadableStoredProjectRow
                        key={entry.key}
                        entry={entry}
                        isOpen={isActiveEntry(entry, activeKey, activeProjectId)}
                        openingKey={openingKey}
                        onSelect={onSelect}
                    />
                )
            )}
        </ul>
    );
};
