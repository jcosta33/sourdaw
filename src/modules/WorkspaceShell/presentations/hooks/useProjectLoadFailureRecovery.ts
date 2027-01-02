import { type RefObject, useEffect, useRef, useState } from 'react';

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

type RecoverySessionRefs = {
    mountedRef: RefObject<boolean>;
    recoveringRef: RefObject<boolean>;
    sessionRef: RefObject<number>;
};

type LaunchRecoveryActionInput = RecoverySessionRefs & {
    setBusy: (busy: boolean) => void;
    setRecoveryError: (error: string | null) => void;
    execute: () => Promise<string | null>;
    fallbackError: string;
};

async function executeBackupRecovery(backupId: string): Promise<string | null> {
    const result = await openProjectBackupAsCopy(backupId, { mode: 'recovery' });
    if (result.status === 'committed') {
        return null;
    }
    return result.status === 'unverified'
        ? 'That backup could not be verified. Reload to return to your saved projects.'
        : 'Could not open that backup as a copy. Reload to return to your saved projects.';
}

async function executeStartupFolderReconnect(): Promise<string | null> {
    const result = await reconnectStartupProjectFolder();
    return result.status === 'opened' ? null : result.message;
}

async function executeOpenBrowserCopy(): Promise<string | null> {
    const result = await openStartupBrowserCopy();
    return result.status === 'opened' ? null : result.message;
}

function launchRecoveryAction({
    mountedRef,
    recoveringRef,
    sessionRef,
    setBusy,
    setRecoveryError,
    execute,
    fallbackError,
}: LaunchRecoveryActionInput): void {
    if (recoveringRef.current) {
        return;
    }
    recoveringRef.current = true;
    const session = sessionRef.current;
    const isCurrent = (): boolean => mountedRef.current && session === sessionRef.current;
    setBusy(true);
    setRecoveryError(null);

    void (async () => {
        try {
            const errorMessage = await execute();
            if (isCurrent() && errorMessage !== null) {
                setRecoveryError(errorMessage);
            }
        } catch {
            if (isCurrent()) {
                setRecoveryError(fallbackError);
            }
        } finally {
            if (session === sessionRef.current) {
                recoveringRef.current = false;
            }
            if (isCurrent()) {
                setBusy(false);
            }
        }
    })();
}

function useRecoveryBackupLookup(projectId: string | undefined): RecoveryBackup | null {
    const [prevProjectId, setPrevProjectId] = useState(projectId);
    const [recoveryBackup, setRecoveryBackup] = useState<RecoveryBackup | null>(null);

    if (prevProjectId !== projectId) {
        setPrevProjectId(projectId);
        setRecoveryBackup(null);
    }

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

    return recoveryBackup;
}

function useRecoverySession(resetKey: string): RecoverySessionRefs {
    const mountedRef = useRef(true);
    const recoveringRef = useRef(false);
    const sessionRef = useRef(0);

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

    return { mountedRef, recoveringRef, sessionRef };
}

/**
 * Look up startup folder and backup recovery options for a failed project load
 * and execute the chosen recovery action without touching unrelated projects.
 */
export function useProjectLoadFailureRecovery(
    projectLoadFailure: ProjectLoadFailureState | null
): ProjectLoadFailureRecoveryState {
    const startupFolder = projectLoadFailure?.startupFolder;
    const canReconnectFolder = startupFolder?.reason === 'permission-needed';
    const canOpenBrowserCopy = startupFolder?.hasUsableBrowserCopy === true;
    const resetKey = `${projectLoadFailure?.projectId ?? ''}:${startupFolder?.reason ?? ''}:${String(canOpenBrowserCopy)}`;

    const recoveryBackup = useRecoveryBackupLookup(projectLoadFailure?.projectId);
    const sessionRefs = useRecoverySession(resetKey);
    const [prevResetKey, setPrevResetKey] = useState(resetKey);
    const [recoveringBackup, setRecoveringBackup] = useState(false);
    const [reconnectingFolder, setReconnectingFolder] = useState(false);
    const [openingBrowserCopy, setOpeningBrowserCopy] = useState(false);
    const [recoveryError, setRecoveryError] = useState<string | null>(null);

    if (prevResetKey !== resetKey) {
        setPrevResetKey(resetKey);
        setRecoveringBackup(false);
        setReconnectingFolder(false);
        setOpeningBrowserCopy(false);
        setRecoveryError(null);
    }

    const shared = { ...sessionRefs, setRecoveryError };
    return {
        recoveryBackup,
        recoveringBackup,
        canReconnectFolder,
        canOpenBrowserCopy,
        reconnectingFolder,
        openingBrowserCopy,
        recoveryError,
        onRecoverFromBackup: () => {
            if (recoveryBackup) {
                launchRecoveryAction({
                    ...shared,
                    setBusy: setRecoveringBackup,
                    execute: () => executeBackupRecovery(recoveryBackup.backupId),
                    fallbackError: 'Could not open that backup as a copy. Reload to return to your saved projects.',
                });
            }
        },
        onReconnectFolder: () => {
            if (canReconnectFolder) {
                launchRecoveryAction({
                    ...shared,
                    setBusy: setReconnectingFolder,
                    execute: executeStartupFolderReconnect,
                    fallbackError: 'Could not reconnect the project folder. Reload to try again.',
                });
            }
        },
        onOpenBrowserCopy: () => {
            if (canOpenBrowserCopy) {
                launchRecoveryAction({
                    ...shared,
                    setBusy: setOpeningBrowserCopy,
                    execute: executeOpenBrowserCopy,
                    fallbackError: 'Could not open the copy kept in this browser. Reload to try again.',
                });
            }
        },
    };
}
