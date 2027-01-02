import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    findNewestValidProjectBackup,
    openProjectBackupAsCopy,
    openStartupBrowserCopy,
    reconnectStartupProjectFolder,
} from '#/modules/Project/useCases';

import { useProjectLoadFailureRecovery } from '../useProjectLoadFailureRecovery';

import type { ProjectLoadFailureState } from '#/modules/Project/stores';

vi.mock('#/modules/Project/useCases', () => ({
    findNewestValidProjectBackup: vi.fn(),
    openProjectBackupAsCopy: vi.fn(),
    openStartupBrowserCopy: vi.fn(),
    reconnectStartupProjectFolder: vi.fn(),
}));

const BACKUP = {
    backupId: 'backup-newest',
    projectId: 'project-1',
    projectName: 'Night Shift',
    createdAt: 1_700_000_060_000,
    projectRevision: 'rev-1',
    byteLength: 4096,
    sha256: 'sha256:abcd',
    audioBufferIds: [],
    audioOwnershipToken: 'token-1',
    storageLocation: 'folder' as const,
};

describe('useProjectLoadFailureRecovery', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(findNewestValidProjectBackup).mockResolvedValue(BACKUP);
        vi.mocked(openProjectBackupAsCopy).mockResolvedValue({
            status: 'committed',
            projectId: 'copy-1',
            projectName: 'Night Shift (Backup)',
            createdAt: 1_700_000_120_000,
        });
        vi.mocked(reconnectStartupProjectFolder).mockResolvedValue({ status: 'opened' });
        vi.mocked(openStartupBrowserCopy).mockResolvedValue({ status: 'opened' });
    });

    it('looks up the newest verified backup when projectId is present and opens it in recovery mode', async () => {
        const { result } = renderHook(() =>
            useProjectLoadFailureRecovery({
                message: 'Session failed',
                projectName: 'Night Shift',
                projectId: 'project-1',
            })
        );

        await waitFor(() => expect(result.current.recoveryBackup).toEqual(BACKUP));
        expect(findNewestValidProjectBackup).toHaveBeenCalledWith('project-1');

        await act(async () => {
            result.current.onRecoverFromBackup();
        });

        await waitFor(() => expect(result.current.recoveringBackup).toBe(false));
        expect(openProjectBackupAsCopy).toHaveBeenCalledWith('backup-newest', { mode: 'recovery' });
        expect(result.current.recoveryError).toBeNull();
    });

    it('sets recoveryError when recovery fails or is unverified', async () => {
        vi.mocked(openProjectBackupAsCopy).mockResolvedValueOnce({ status: 'unverified' });

        const { result } = renderHook(() =>
            useProjectLoadFailureRecovery({
                message: 'Session failed',
                projectName: 'Night Shift',
                projectId: 'project-1',
            })
        );

        await waitFor(() => expect(result.current.recoveryBackup).toEqual(BACKUP));

        await act(async () => {
            result.current.onRecoverFromBackup();
        });

        await waitFor(() => expect(result.current.recoveryError).toMatch(/could not be verified/i));
        expect(result.current.recoveringBackup).toBe(false);
    });

    it('clears recoveryBackup when failure clears or projectId is absent', async () => {
        const { result, rerender } = renderHook<
            ReturnType<typeof useProjectLoadFailureRecovery>,
            { failure: ProjectLoadFailureState | null }
        >(({ failure }) => useProjectLoadFailureRecovery(failure), {
            initialProps: {
                failure: {
                    message: 'Session failed',
                    projectName: 'Night Shift',
                    projectId: 'project-1',
                },
            },
        });

        await waitFor(() => expect(result.current.recoveryBackup).toEqual(BACKUP));

        rerender({ failure: null });

        expect(result.current.recoveryBackup).toBeNull();
        expect(result.current.recoveryError).toBeNull();
    });

    it('reconnects the startup folder, surfaces permission denial, and resets error when failure reason changes', async () => {
        vi.mocked(reconnectStartupProjectFolder).mockResolvedValueOnce({
            status: 'permission-denied',
            message: 'Folder access was not granted.',
        });

        const { result, rerender } = renderHook<
            ReturnType<typeof useProjectLoadFailureRecovery>,
            { failure: ProjectLoadFailureState }
        >(({ failure }) => useProjectLoadFailureRecovery(failure), {
            initialProps: {
                failure: {
                    message: 'Permission needed',
                    projectName: 'Night Shift',
                    projectId: 'project-1',
                    startupFolder: {
                        reason: 'permission-needed',
                        folderName: 'Night Shift Folder',
                        hasUsableBrowserCopy: true,
                    },
                },
            },
        });

        expect(result.current.canReconnectFolder).toBe(true);
        expect(result.current.canOpenBrowserCopy).toBe(true);

        await act(async () => {
            result.current.onReconnectFolder();
        });

        await waitFor(() => expect(result.current.reconnectingFolder).toBe(false));
        expect(reconnectStartupProjectFolder).toHaveBeenCalledOnce();
        expect(result.current.recoveryError).toBe('Folder access was not granted.');

        rerender({
            failure: {
                message: 'Folder missing',
                projectName: 'Night Shift',
                projectId: 'project-1',
                startupFolder: {
                    reason: 'folder-missing',
                    folderName: 'Night Shift Folder',
                    hasUsableBrowserCopy: true,
                },
            },
        });

        expect(result.current.canReconnectFolder).toBe(false);
        expect(result.current.canOpenBrowserCopy).toBe(true);
        expect(result.current.recoveryError).toBeNull();
    });

    it('opens the startup browser copy and reports failures', async () => {
        vi.mocked(openStartupBrowserCopy).mockResolvedValueOnce({
            status: 'failed',
            message: 'Could not open the copy kept in this browser.',
        });

        const { result } = renderHook(() =>
            useProjectLoadFailureRecovery({
                message: 'Folder missing',
                projectName: 'Night Shift',
                projectId: 'project-1',
                startupFolder: {
                    reason: 'folder-missing',
                    folderName: 'Night Shift Folder',
                    hasUsableBrowserCopy: true,
                },
            })
        );

        await act(async () => {
            result.current.onOpenBrowserCopy();
        });

        await waitFor(() => expect(result.current.openingBrowserCopy).toBe(false));
        expect(openStartupBrowserCopy).toHaveBeenCalledOnce();
        expect(result.current.recoveryError).toBe('Could not open the copy kept in this browser.');

        await act(async () => {
            result.current.onOpenBrowserCopy();
        });

        await waitFor(() => expect(result.current.openingBrowserCopy).toBe(false));
        expect(openStartupBrowserCopy).toHaveBeenCalledTimes(2);
        expect(result.current.recoveryError).toBeNull();
    });

    it('derives canOpenBrowserCopy=false when hasUsableBrowserCopy is false, guards concurrent actions, and catches rejections', async () => {
        let resolveReconnect!: (value: { status: 'opened' }) => void;
        vi.mocked(reconnectStartupProjectFolder).mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveReconnect = resolve;
                })
        );

        const { result, rerender } = renderHook<
            ReturnType<typeof useProjectLoadFailureRecovery>,
            { failure: ProjectLoadFailureState }
        >(({ failure }) => useProjectLoadFailureRecovery(failure), {
            initialProps: {
                failure: {
                    message: 'Permission needed',
                    projectName: 'Night Shift',
                    projectId: 'project-1',
                    startupFolder: {
                        reason: 'permission-needed',
                        folderName: 'Night Shift Folder',
                        hasUsableBrowserCopy: false,
                    },
                },
            },
        });

        expect(result.current.canReconnectFolder).toBe(true);
        expect(result.current.canOpenBrowserCopy).toBe(false);

        await act(async () => {
            result.current.onOpenBrowserCopy();
        });
        expect(openStartupBrowserCopy).not.toHaveBeenCalled();

        rerender({
            failure: {
                message: 'Permission needed',
                projectName: 'Night Shift',
                projectId: 'project-1',
                startupFolder: {
                    reason: 'permission-needed',
                    folderName: 'Night Shift Folder',
                    hasUsableBrowserCopy: true,
                },
            },
        });

        act(() => {
            result.current.onReconnectFolder();
        });
        expect(result.current.reconnectingFolder).toBe(true);

        act(() => {
            result.current.onOpenBrowserCopy();
            result.current.onRecoverFromBackup();
        });
        expect(openStartupBrowserCopy).not.toHaveBeenCalled();
        expect(openProjectBackupAsCopy).not.toHaveBeenCalled();

        await act(async () => {
            resolveReconnect({ status: 'opened' });
        });
        expect(result.current.reconnectingFolder).toBe(false);

        vi.mocked(openStartupBrowserCopy).mockRejectedValueOnce(new Error('unexpected failure'));
        await act(async () => {
            result.current.onOpenBrowserCopy();
        });
        await waitFor(() => expect(result.current.openingBrowserCopy).toBe(false));
        expect(result.current.recoveryError).toBe('Could not open the copy kept in this browser. Reload to try again.');
    });
});
