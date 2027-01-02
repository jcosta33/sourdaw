import { useEffect, useRef, useState } from 'react';

import {
    findNewestValidProjectBackup,
    openProjectBackupAsCopy,
    openStartupBrowserCopy,
    reconnectStartupProjectFolder,
} from '#/modules/Project/useCases';

import type { ProjectLoadFailureState } from '#/modules/Project/stores';

type RecoveryBackup = NonNullable<Awaited<ReturnType<typeof findNewestValidProjectBackup>>>;

type ProjectLoadFailureRecoveryState = {
    recoveryBackup: RecoveryBackup | null;
    recoveringBackup: boolean;
    canReconnectFolder: boolean;
    canOpenBrowserCopy: boolean;
    reconnectingFolder: boolean;
    openingBrowserCopy: boolean;
    recoveryError: string | null;
    onRecoverFromBackup: () => void;
    onReconnectFolder: () => void;
    onOpenBrowserCopy: () => void;
};

type RunBackupRecoveryInput = {
    backupId: string;
    isCurrent: () => boolean;
    setRecoveryError: (error: string | null) => void;
    onSettled: () => void;
};

async function runBackupRecovery({
    backupId,
    isCurrent,
    setRecoveryError,
    onSettled,
}: RunBackupRecoveryInput): Promise<void> {
    try {
        const result = await openProjectBackupAsCopy(backupId, { mode: 'recovery' });
        if (!isCurrent()) {
            return;
        }
        if (result.status !== 'committed') {
            setRecoveryError(
                result.status === 'unverified'
                    ? 'That backup could not be verified. Reload to return to your saved projects.'
                    : 'Could not open that backup as a copy. Reload to return to your saved projects.'
            );
        }
    } catch {
        if (isCurrent()) {
            setRecoveryError('Could not open that backup as a copy. Reload to return to your saved projects.');
        }
    } finally {
        onSettled();
    }
}

async function runStartupFolderReconnect({
    isCurrent,
    setRecoveryError,
    onSettled,
}: {
    isCurrent: () => boolean;
    setRecoveryError: (error: string | null) => void;
    onSettled: () => void;
}): Promise<void> {
    try {
        const result = await reconnectStartupProjectFolder();
        if (!isCurrent()) {
            return;
        }
        if (result.status !== 'opened') {
            setRecoveryError(result.message);
        }
    } catch {
        if (isCurrent()) {
            setRecoveryError('Could not reconnect the project folder. Reload to try again.');
        }
    } finally {
        onSettled();
    }
}

async function runOpenBrowserCopy({
    isCurrent,
    setRecoveryError,
    onSettled,
}: {
    isCurrent: () => boolean;
    setRecoveryError: (error: string | null) => void;
    onSettled: () => void;
}): Promise<void> {
    try {
        const result = await openStartupBrowserCopy();
        if (!isCurrent()) {
            return;
        }
        if (result.status !== 'opened') {
            setRecoveryError(result.message);
        }
    } catch {
        if (isCurrent()) {
            setRecoveryError('Could not open the copy kept in this browser. Reload to try again.');
        }
    } finally {
        onSettled();
    }
}

/**
 * Look up startup folder and backup recovery options for a failed project load
 * and execute the chosen recovery action without touching unrelated projects.
 */
export function useProjectLoadFailureRecovery(
    projectLoadFailure: ProjectLoadFailureState | null
): ProjectLoadFailureRecoveryState {
    const projectId = projectLoadFailure?.projectId;
    const startupFolder = projectLoadFailure?.startupFolder;
    const canReconnectFolder = startupFolder?.reason === 'permission-needed';
    const canOpenBrowserCopy = startupFolder?.hasUsableBrowserCopy === true;
    const resetKey = `${projectId ?? ''}:${startupFolder?.reason ?? ''}:${String(canOpenBrowserCopy)}`;

    const [prevProjectId, setPrevProjectId] = useState(projectId);
    const [prevResetKey, setPrevResetKey] = useState(resetKey);
    const [recoveryBackup, setRecoveryBackup] = useState<RecoveryBackup | null>(null);
    const [recoveringBackup, setRecoveringBackup] = useState(false);
    const [reconnectingFolder, setReconnectingFolder] = useState(false);
    const [openingBrowserCopy, setOpeningBrowserCopy] = useState(false);
    const [recoveryError, setRecoveryError] = useState<string | null>(null);

    const mountedRef = useRef(true);
    const recoveringRef = useRef(false);
    const sessionRef = useRef(0);

    if (prevProjectId !== projectId) {
        setPrevProjectId(projectId);
        setRecoveryBackup(null);
    }
    if (prevResetKey !== resetKey) {
        setPrevResetKey(resetKey);
        setRecoveringBackup(false);
        setReconnectingFolder(false);
        setOpeningBrowserCopy(false);
        setRecoveryError(null);
    }

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    useEffect(() => {
        sessionRef.current += 1;
        recoveringRef.current = false;
    }, [resetKey]);

    useEffect(() => {
        if (!projectId) {
            return undefined;
        }

        const controller = new AbortController();
        void (async () => {
            try {
                const backup = await findNewestValidProjectBackup(projectId);
                if (!controller.signal.aborted) {
                    setRecoveryBackup(backup);
                }
            } catch {
                if (!controller.signal.aborted) {
                    setRecoveryBackup(null);
                }
            }
        })();

        return () => {
            controller.abort();
        };
    }, [projectId]);

    const onRecoverFromBackup = (): void => {
        if (!recoveryBackup || recoveringRef.current) {
            return;
        }
        recoveringRef.current = true;
        const session = sessionRef.current;
        const isCurrent = (): boolean => mountedRef.current && session === sessionRef.current;
        setRecoveringBackup(true);
        setRecoveryError(null);

        void runBackupRecovery({
            backupId: recoveryBackup.backupId,
            isCurrent,
            setRecoveryError,
            onSettled: () => {
                if (session === sessionRef.current) {
                    recoveringRef.current = false;
                }
                if (isCurrent()) {
                    setRecoveringBackup(false);
                }
            },
        });
    };

    const onReconnectFolder = (): void => {
        if (!canReconnectFolder || recoveringRef.current) {
            return;
        }
        recoveringRef.current = true;
        const session = sessionRef.current;
        const isCurrent = (): boolean => mountedRef.current && session === sessionRef.current;
        setReconnectingFolder(true);
        setRecoveryError(null);

        void runStartupFolderReconnect({
            isCurrent,
            setRecoveryError,
            onSettled: () => {
                if (session === sessionRef.current) {
                    recoveringRef.current = false;
                }
                if (isCurrent()) {
                    setReconnectingFolder(false);
                }
            },
        });
    };

    const onOpenBrowserCopy = (): void => {
        if (!canOpenBrowserCopy || recoveringRef.current) {
            return;
        }
        recoveringRef.current = true;
        const session = sessionRef.current;
        const isCurrent = (): boolean => mountedRef.current && session === sessionRef.current;
        setOpeningBrowserCopy(true);
        setRecoveryError(null);

        void runOpenBrowserCopy({
            isCurrent,
            setRecoveryError,
            onSettled: () => {
                if (session === sessionRef.current) {
                    recoveringRef.current = false;
                }
                if (isCurrent()) {
                    setOpeningBrowserCopy(false);
                }
            },
        });
    };

    return {
        recoveryBackup,
        recoveringBackup,
        canReconnectFolder,
        canOpenBrowserCopy,
        reconnectingFolder,
        openingBrowserCopy,
        recoveryError,
        onRecoverFromBackup,
        onReconnectFolder,
        onOpenBrowserCopy,
    };
}
