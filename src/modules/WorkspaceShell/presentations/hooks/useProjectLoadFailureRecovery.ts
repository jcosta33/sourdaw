import { useEffect, useRef, useState } from 'react';

import { findNewestValidProjectBackup, openProjectBackupAsCopy } from '#/modules/Project/useCases';

import type { ProjectLoadFailureState } from '#/modules/Project/stores';

type RecoveryBackup = NonNullable<Awaited<ReturnType<typeof findNewestValidProjectBackup>>>;

type ProjectLoadFailureRecoveryState = {
    recoveryBackup: RecoveryBackup | null;
    recoveringBackup: boolean;
    recoveryError: string | null;
    onRecoverFromBackup: () => void;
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

/**
 * Look up the newest verified backup for a failed project load and open it as
 * an independent copy on demand without touching the damaged project.
 */
export function useProjectLoadFailureRecovery(
    projectLoadFailure: ProjectLoadFailureState | null
): ProjectLoadFailureRecoveryState {
    const projectId = projectLoadFailure?.projectId;
    const [prevProjectId, setPrevProjectId] = useState(projectId);
    const [recoveryBackup, setRecoveryBackup] = useState<RecoveryBackup | null>(null);
    const [recoveringBackup, setRecoveringBackup] = useState(false);
    const [recoveryError, setRecoveryError] = useState<string | null>(null);

    const mountedRef = useRef(true);
    const recoveringRef = useRef(false);
    const sessionRef = useRef(0);

    if (prevProjectId !== projectId) {
        setPrevProjectId(projectId);
        setRecoveryBackup(null);
        setRecoveringBackup(false);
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

    return {
        recoveryBackup,
        recoveringBackup,
        recoveryError,
        onRecoverFromBackup,
    };
}
