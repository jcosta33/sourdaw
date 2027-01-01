import { type ReactElement, type ReactNode, useEffect, useRef, useState } from 'react';

import { AlertTriangle, Loader2, XIcon } from 'lucide-react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '#/components/ui/dialog';
import { useStore } from '#/infra/store/useStore';
import { formatBackupSize, formatBackupStorageLocation, formatBackupTimestamp } from '#/utils/formatBackupDetails';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { projectLoadFailureStore } from '../../stores/projectLoadFailureStore';
import { defaultProjectStoreState, projectStore } from '../../stores/projectStore';
import { listProjectBackups } from '../../useCases/projectBackups/listProjectBackups';
import { openProjectBackupAsCopy } from '../../useCases/projectBackups/openProjectBackupAsCopy';

export type ProjectBackupsDialogProps = {
    open: boolean;
    onClose: () => void;
};

type ProjectBackupEntry = Awaited<ReturnType<typeof listProjectBackups>>[number];

const LOAD_ERROR_MESSAGE = 'Could not load automatic backups. Please try again.';

function useProjectBackupsList(open: boolean, projectId: string | undefined) {
    const [entries, setEntries] = useState<readonly ProjectBackupEntry[]>([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [loadGeneration, setLoadGeneration] = useState(0);

    const refresh = (): void => {
        setError(null);
        setLoading(Boolean(projectId));
        setLoadGeneration((generation) => generation + 1);
    };

    const [prevOpen, setPrevOpen] = useState(open);
    const [prevProjectId, setPrevProjectId] = useState(projectId);
    if (prevOpen !== open || prevProjectId !== projectId) {
        setPrevOpen(open);
        setPrevProjectId(projectId);
        if (open) {
            setEntries([]);
            refresh();
        }
    }

    useEffect(() => {
        if (!open || !projectId) {
            return undefined;
        }
        const controller = new AbortController();
        void (async () => {
            try {
                const nextEntries = await listProjectBackups(projectId);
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
    }, [open, projectId, loadGeneration]);

    return { entries, loading, error, refresh };
}

type RunOpenBackupInput = {
    entry: ProjectBackupEntry;
    isCurrent: () => boolean;
    onClose: () => void;
    onRefresh: () => void;
    onSettled: () => void;
};

async function runOpenBackupAsCopy({
    entry,
    isCurrent,
    onClose,
    onRefresh,
    onSettled,
}: RunOpenBackupInput): Promise<void> {
    try {
        const result = await openProjectBackupAsCopy(entry.backupId);
        if (!isCurrent()) {
            return;
        }
        if (result.status === 'committed') {
            onClose();
            notifyUser(`Opened backup copy "${result.projectName}".`, 'info');
            return;
        }
        if (result.status === 'unverified') {
            notifyUser('That backup could not be verified.', 'error');
            return;
        }
        if (result.status === 'failed') {
            if (projectLoadFailureStore.value !== null) {
                onClose();
                return;
            }
            notifyUser('Could not open that backup as a copy.', 'error');
        }
    } catch {
        if (!isCurrent()) {
            return;
        }
        if (projectLoadFailureStore.value !== null) {
            onClose();
            return;
        }
        notifyUser('Could not open that backup as a copy.', 'error');
    } finally {
        onSettled();
    }
}

const BackupsError = ({ message, onRetry }: { message: string; onRetry: () => void }): ReactElement => (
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

type BackupRowProps = {
    entry: ProjectBackupEntry;
    openingBackupId: string | null;
    onSelect: (entry: ProjectBackupEntry) => void;
};

const ProjectBackupRow = ({ entry, openingBackupId, onSelect }: BackupRowProps): ReactElement => {
    const isOpening = openingBackupId === entry.backupId;
    const isWaiting = openingBackupId !== null && !isOpening;
    const timestamp = formatBackupTimestamp(entry.createdAt);
    const size = formatBackupSize(entry.byteLength);
    const location = formatBackupStorageLocation(entry.storageLocation);

    return (
        <li className="flex items-center justify-between gap-3 rounded-sm px-2 py-2 hover:bg-accent/40">
            <div className="min-w-0 flex-1">
                <div className="text-[13px] leading-[18px] text-text-primary">{timestamp}</div>
                <div className="text-caption leading-[15px] text-text-tertiary">
                    {size} · {location}
                </div>
            </div>
            <Button
                variant="default"
                size="sm"
                type="button"
                className="shrink-0"
                disabled={isWaiting}
                aria-disabled={isOpening}
                aria-busy={isOpening}
                aria-label={`Open backup from ${timestamp} as copy`}
                onClick={() => {
                    if (openingBackupId === null) {
                        onSelect(entry);
                    }
                }}
            >
                {isOpening ? (
                    <Loader2
                        className="mr-1.5 size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                    />
                ) : null}
                Open as Copy
            </Button>
        </li>
    );
};

type ProjectBackupsListContentProps = {
    entries: readonly ProjectBackupEntry[];
    loading: boolean;
    error: string | null;
    openingBackupId: string | null;
    onSelect: (entry: ProjectBackupEntry) => void;
    onRetry: () => void;
};

const ProjectBackupsListContent = ({
    entries,
    loading,
    error,
    openingBackupId,
    onSelect,
    onRetry,
}: ProjectBackupsListContentProps): ReactElement => {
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
                <span>Loading automatic backups…</span>
            </Row>
        );
    }

    if (error !== null) {
        return <BackupsError message={error} onRetry={onRetry} />;
    }

    if (entries.length === 0) {
        return (
            <p className="text-caption leading-8 text-text-tertiary">No automatic backups found for this project.</p>
        );
    }

    return (
        <ul
            aria-label="Automatic backups"
            className="-mx-2 flex max-h-[60vh] min-h-0 flex-col overflow-y-auto overscroll-contain"
        >
            {entries.map((entry) => (
                <ProjectBackupRow
                    key={entry.backupId}
                    entry={entry}
                    openingBackupId={openingBackupId}
                    onSelect={onSelect}
                />
            ))}
        </ul>
    );
};

const ProjectBackupsSheet = ({
    projectName,
    children,
}: {
    projectName: string;
    children: ReactNode;
}): ReactElement => (
    <DialogContent
        frame="flush"
        showCloseButton={false}
        className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-[520px]"
    >
        <div className="pt-[18px] pr-[53px] pb-[13px] pl-[23px]">
            <DialogTitle className="text-xl leading-[26px]">Automatic Backups</DialogTitle>
            <DialogDescription className="mt-1 text-caption leading-[15px] text-text-tertiary">
                Open a dated backup of “{projectName}” as an independent copy.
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

export const ProjectBackupsDialog = ({ open, onClose }: ProjectBackupsDialogProps): ReactElement => {
    const activeProject = useStore(projectStore, defaultProjectStoreState);
    const activeProjectId = activeProject.initialized ? activeProject.projectId : undefined;
    const list = useProjectBackupsList(open, activeProjectId);
    const [openingBackupId, setOpeningBackupId] = useState<string | null>(null);
    const mountedRef = useRef(true);
    const openingRef = useRef(false);
    const sessionRef = useRef(0);

    const [prevOpen, setPrevOpen] = useState(open);
    if (prevOpen !== open) {
        setPrevOpen(open);
        if (open) {
            setOpeningBackupId(null);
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

    const handleSelect = (entry: ProjectBackupEntry): void => {
        if (openingRef.current) {
            return;
        }
        openingRef.current = true;
        const session = sessionRef.current;
        const isCurrent = (): boolean => mountedRef.current && session === sessionRef.current;
        setOpeningBackupId(entry.backupId);
        void runOpenBackupAsCopy({
            entry,
            isCurrent,
            onClose,
            onRefresh: list.refresh,
            onSettled: () => {
                if (session === sessionRef.current) {
                    openingRef.current = false;
                }
                if (isCurrent()) {
                    setOpeningBackupId(null);
                }
            },
        });
    };

    return (
        <Dialog
            open={open}
            onOpenChange={(nextOpen) => {
                if (!nextOpen && openingBackupId === null) {
                    onClose();
                }
            }}
        >
            <ProjectBackupsSheet projectName={activeProject.name}>
                <ProjectBackupsListContent
                    entries={list.entries}
                    loading={list.loading}
                    error={list.error}
                    openingBackupId={openingBackupId}
                    onSelect={handleSelect}
                    onRetry={list.refresh}
                />
            </ProjectBackupsSheet>
        </Dialog>
    );
};
