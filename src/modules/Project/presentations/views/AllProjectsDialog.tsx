import { type ReactElement, type ReactNode, useEffect, useRef, useState } from 'react';

import { XIcon } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '#/components/ui/dialog';
import { useStore } from '#/infra/store/useStore';
import { isDesktopRuntime } from '#/utils/desktopRuntime';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { projectLoadFailureStore } from '../../stores/projectLoadFailureStore';
import { defaultProjectStoreState, projectStore } from '../../stores/projectStore';
import { offerBackupRecoveryForFailedOpen } from '../../useCases/projectBackups/offerBackupRecoveryForFailedOpen';
import { getProjectSnapshotKey } from '../../useCases/projectPersistence/getProjectSnapshotKey';
import {
    listStoredProjects,
    type ReadableStoredProjectEntry,
    type StoredProjectEntry,
} from '../../useCases/recentProjects/listStoredProjects';
import { openStoredProject } from '../../useCases/recentProjects/openStoredProject';
import { removeFromRecentProjects } from '../../useCases/recentProjects/removeFromRecentProjects';

import { StoredProjectsList } from './StoredProjectsList';

export type AllProjectsDialogProps = {
    open: boolean;
    onClose: () => void;
};

const LOAD_ERROR_MESSAGE = 'Could not load stored projects. Please try again.';

function useStoredProjectsList(open: boolean) {
    const [entries, setEntries] = useState<readonly StoredProjectEntry[]>([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [loadGeneration, setLoadGeneration] = useState(0);

    const refresh = (): void => {
        setError(null);
        setLoading(true);
        setLoadGeneration((generation) => generation + 1);
    };

    const [prevOpen, setPrevOpen] = useState(open);
    if (prevOpen !== open) {
        setPrevOpen(open);
        if (open) {
            setEntries([]);
            refresh();
        }
    }

    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const controller = new AbortController();
        void (async () => {
            try {
                const nextEntries = await listStoredProjects();
                if (controller.signal.aborted) {
                    return;
                }
                setEntries(nextEntries);
                setError(null);
                setLoading(false);
            } catch {
                if (controller.signal.aborted) {
                    return;
                }
                setEntries([]);
                setError(LOAD_ERROR_MESSAGE);
                setLoading(false);
            }
        })();
        return () => {
            controller.abort();
        };
    }, [open, loadGeneration]);

    return { entries, loading, error, refresh };
}

type RunOpenStoredProjectInput = {
    entry: ReadableStoredProjectEntry;
    isCurrent: () => boolean;
    onClose: () => void;
    onRefresh: () => void;
    onSettled: () => void;
};

function hasProjectLoadFailure(): boolean {
    return projectLoadFailureStore.value !== null;
}

async function handleFailedStoredProjectOpen({
    entry,
    isCurrent,
    onClose,
}: Pick<RunOpenStoredProjectInput, 'entry' | 'isCurrent' | 'onClose'>): Promise<void> {
    if (hasProjectLoadFailure()) {
        onClose();
        return;
    }
    if (entry.projectId) {
        const recovery = await offerBackupRecoveryForFailedOpen({
            projectId: entry.projectId,
            projectName: entry.name,
            shouldContinue: isCurrent,
        });
        if (!isCurrent()) {
            return;
        }
        if (recovery === 'recovered') {
            onClose();
            notifyUser(`Opened a backup copy of "${entry.name}".`, 'info');
            return;
        }
        if (recovery === 'cancelled') {
            return;
        }
    }
    if (hasProjectLoadFailure()) {
        onClose();
        return;
    }
    notifyUser(`Could not open "${entry.name}" — see logs for details.`, 'error');
}

async function runOpenStoredProject({
    entry,
    isCurrent,
    onClose,
    onRefresh,
    onSettled,
}: RunOpenStoredProjectInput): Promise<void> {
    try {
        const outcome = await openStoredProject(entry);
        if (!isCurrent()) {
            return;
        }
        if (outcome === 'committed' || outcome === 'already-open') {
            onClose();
            return;
        }
        if (outcome === 'not-found') {
            notifyUser(`Could not find "${entry.name}".`, 'error');
            removeFromRecentProjects(entry.key);
            onRefresh();
            return;
        }
        if (outcome === 'failed') {
            await handleFailedStoredProjectOpen({ entry, isCurrent, onClose });
        }
    } catch {
        if (!isCurrent()) {
            return;
        }
        if (projectLoadFailureStore.value !== null) {
            onClose();
            return;
        }
        notifyUser(`Could not open "${entry.name}" — see logs for details.`, 'error');
    } finally {
        onSettled();
    }
}

// The 1px border is part of the width, so the 23px side paddings put the content 24px in.
// Close comes last in the document, so the projects stay ahead of it in the focus order.
const AllProjectsSheet = ({ children }: { children: ReactNode }): ReactElement => {
    const storedWhere = isDesktopRuntime() ? 'on this computer' : 'in this browser';

    return (
        <DialogContent
            frame="flush"
            showCloseButton={false}
            className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-[520px]"
        >
            <div className="pt-[18px] pr-[53px] pb-[13px] pl-[23px]">
                <DialogTitle className="text-xl leading-[26px]">All Projects</DialogTitle>
                <DialogDescription className="mt-1 text-caption leading-[15px] text-text-tertiary">
                    Stored {storedWhere}.
                </DialogDescription>
            </div>

            <div className="flex min-h-0 flex-col px-[23px] pb-[15px]">{children}</div>

            <DialogClose asChild>
                <Button variant="ghost" size="icon-sm" aria-label="Close" className="absolute top-4 right-[15px]">
                    <XIcon className="size-4" />
                </Button>
            </DialogClose>
        </DialogContent>
    );
};

export const AllProjectsDialog = ({ open, onClose }: AllProjectsDialogProps): ReactElement => {
    const list = useStoredProjectsList(open);
    const [openingKey, setOpeningKey] = useState<string | null>(null);
    const mountedRef = useRef(true);
    const openingRef = useRef(false);
    const sessionRef = useRef(0);

    const activeProject = useStore(projectStore, defaultProjectStoreState);
    const activeKey = activeProject.initialized ? getProjectSnapshotKey(activeProject.createdAt) : null;
    const activeProjectId = activeProject.projectId;

    const [prevOpen, setPrevOpen] = useState(open);
    if (prevOpen !== open) {
        setPrevOpen(open);
        if (open) {
            setOpeningKey(null);
        }
    }

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    useEffect(() => {
        sessionRef.current += 1;
        openingRef.current = false;
    }, [open]);

    const handleSelect = (entry: ReadableStoredProjectEntry): void => {
        if (openingRef.current) {
            return;
        }
        openingRef.current = true;
        const session = sessionRef.current;
        const isCurrent = (): boolean => mountedRef.current && session === sessionRef.current;
        setOpeningKey(entry.key);
        void runOpenStoredProject({
            entry,
            isCurrent,
            onClose,
            onRefresh: list.refresh,
            onSettled: () => {
                if (session === sessionRef.current) {
                    openingRef.current = false;
                }
                if (isCurrent()) {
                    setOpeningKey(null);
                }
            },
        });
    };

    return (
        <Dialog
            open={open}
            onOpenChange={(nextOpen) => {
                if (!nextOpen && openingKey === null) {
                    onClose();
                }
            }}
        >
            <AllProjectsSheet>
                <StoredProjectsList
                    entries={list.entries}
                    loading={list.loading}
                    error={list.error}
                    activeKey={activeKey}
                    activeProjectId={activeProjectId}
                    openingKey={openingKey}
                    onSelect={handleSelect}
                    onRetry={list.refresh}
                />
            </AllProjectsSheet>
        </Dialog>
    );
};
