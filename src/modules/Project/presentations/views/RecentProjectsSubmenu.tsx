import { type ReactElement, type KeyboardEvent, type MouseEvent, useEffect, useRef, useState } from 'react';

import { Trash2 } from 'lucide-react';

import { Button } from '#/components/ui/button';
import {
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuPortal,
    DropdownMenuSeparator,
    DropdownMenuSub,
    DropdownMenuSubContent,
    DropdownMenuSubTrigger,
} from '#/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { openAllProjectsDialog } from '#/modules/WorkspaceShell/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { projectLoadFailureStore } from '../../stores/projectLoadFailureStore';
import { offerBackupRecoveryForFailedOpen } from '../../useCases/projectBackups/offerBackupRecoveryForFailedOpen';
import { pendingProjectReplacements } from '../../useCases/projectPersistence/pendingProjectReplacements';
import { getRecentProjects, type RecentProjectEntry } from '../../useCases/recentProjects/helpers';
import { openStoredProject } from '../../useCases/recentProjects/openStoredProject';
import { removeFromRecentProjects } from '../../useCases/recentProjects/removeFromRecentProjects';
import { SAVED_PROJECT_NAVIGATION_LABELS } from '../../useCases/savedProjectNavigationLabels';

const formatRelativeTime = (timestamp: number): string => {
    const now = Date.now();
    const diff = now - timestamp;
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

/**
 * Moves focus off a row that is about to be removed: to the next row, else the one before it. All projects
 * leads the list, so it takes the focus when the row was the only one.
 */
const focusNeighbour = (row: Element): void => {
    const items = Array.from(row.closest('[role="menu"]')?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    const index = items.findIndex((item) => item === row);
    const neighbour = items[index + 1] ?? items[index - 1];
    neighbour?.focus();
};

function hasProjectLoadFailure(): boolean {
    return projectLoadFailureStore.value !== null;
}

async function openRecentProjectEntry(
    entry: RecentProjectEntry,
    isMounted: () => boolean,
    onEntriesChanged: (entries: RecentProjectEntry[]) => void
): Promise<void> {
    const isStillChosen = pendingProjectReplacements.capture();
    const outcome = await openStoredProject(entry);
    if (outcome === 'not-found') {
        notifyUser(`Could not find "${entry.name}" — removing it from recent projects.`, 'error');
        removeFromRecentProjects(entry.key);
        if (isMounted()) {
            onEntriesChanged(getRecentProjects());
        }
        return;
    }
    if (outcome !== 'failed' || hasProjectLoadFailure()) {
        return;
    }
    if (entry.projectId) {
        const recovery = await offerBackupRecoveryForFailedOpen({
            projectId: entry.projectId,
            projectName: entry.name,
            shouldContinue: isStillChosen,
        });
        if (recovery === 'recovered') {
            notifyUser(`Opened a backup copy of "${entry.name}".`, 'info');
            return;
        }
        if (recovery === 'cancelled') {
            return;
        }
    }
    if (isStillChosen() && !hasProjectLoadFailure()) {
        notifyUser(`Could not open "${entry.name}" — see logs for details.`, 'error');
    }
}

const RecentProjectEntries = (): ReactElement => {
    // The submenu mounts each time it opens, so the list is read fresh each time.
    const [entries, setEntries] = useState<RecentProjectEntry[]>(getRecentProjects);
    const mountedRef = useRef(true);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const handleLoad = (entry: RecentProjectEntry) => {
        void openRecentProjectEntry(entry, () => mountedRef.current, setEntries);
    };

    const handleRemove = (entry: RecentProjectEntry, event?: MouseEvent) => {
        event?.stopPropagation();
        removeFromRecentProjects(entry.key);
        setEntries(getRecentProjects());
        notifyUser(`Removed "${entry.name}" from Recent. It stays under All projects.`, 'info');
    };

    const handleEntryKeyDown = (entry: RecentProjectEntry, event: KeyboardEvent) => {
        if (event.key === 'Delete' || event.key === 'Backspace') {
            event.preventDefault();
            focusNeighbour(event.currentTarget);
            handleRemove(entry);
        }
    };

    return (
        <>
            <DropdownMenuItem data-testid="menu-all-projects" onSelect={openAllProjectsDialog}>
                {SAVED_PROJECT_NAVIGATION_LABELS.allProjects}
            </DropdownMenuItem>

            {entries.length > 0 ? (
                <>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel>{SAVED_PROJECT_NAVIGATION_LABELS.recent}</DropdownMenuLabel>
                </>
            ) : null}

            {entries.map((entry) => (
                <DropdownMenuItem
                    className="group cursor-pointer gap-2"
                    key={entry.key}
                    onSelect={() => handleLoad(entry)}
                    onKeyDown={(event) => handleEntryKeyDown(entry, event)}
                >
                    <div className="min-w-0 flex-1">
                        <div className="truncate">{entry.name}</div>
                        <div className="text-caption text-text-tertiary">{formatRelativeTime(entry.updatedAt)}</div>
                    </div>
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <Button
                                variant="bare"
                                size="bare"
                                type="button"
                                tabIndex={-1}
                                className="opacity-0 group-hover:opacity-100 group-focus:opacity-100 p-0.5 rounded hover:bg-destructive/20 transition-all"
                                title="Remove from Recent — stays under All projects"
                                aria-label={`Remove ${entry.name} from recent projects — stays under All projects`}
                                onClick={(event) => handleRemove(entry, event)}
                            >
                                <Trash2
                                    className="size-3 text-muted-foreground hover:text-destructive"
                                    aria-hidden="true"
                                />
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent>Remove from Recent — stays under All projects</TooltipContent>
                    </Tooltip>
                </DropdownMenuItem>
            ))}
        </>
    );
};

/** The Project menu's second level: All projects and the recent list. */
export const RecentProjectsSubmenu = (): ReactElement => (
    <DropdownMenuSub>
        <DropdownMenuSubTrigger>{SAVED_PROJECT_NAVIGATION_LABELS.recent}</DropdownMenuSubTrigger>
        <DropdownMenuPortal>
            <DropdownMenuSubContent
                collisionPadding={8}
                loop
                className="w-56 max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto overscroll-contain"
            >
                <RecentProjectEntries />
            </DropdownMenuSubContent>
        </DropdownMenuPortal>
    </DropdownMenuSub>
);
