import { beforeEach, describe, expect, it, vi } from 'vitest';

import { pendingProjectReplacements } from '../../pendingProjectReplacements';
import { importProjectFromPath } from '../importProjectFromPath';

import type { ProjectLoadTransaction } from '../../helpers/runProjectLoadTransaction';

const transactionSentinel: ProjectLoadTransaction = {
    prepare: vi.fn(),
    activate: vi.fn(),
    abandon: vi.fn(),
    canActivate: vi.fn(),
    isCurrent: vi.fn(),
    signal: new AbortController().signal,
};

const mocks = vi.hoisted(() => ({
    readNativeFile: vi.fn<(filePath: string) => Promise<File>>(),
    settleOutgoingProject:
        vi.fn<(input: { shouldContinue: () => boolean }) => Promise<'stay' | 'save-closed-takes' | 'discard'>>(),
    runProjectLoadTransaction: vi.fn<() => ProjectLoadTransaction>(),
    executeProjectImport:
        vi.fn<
            (input: {
                file: File;
                outgoingProject: 'save-closed-takes' | 'discard';
                isStillChosen: () => boolean;
                transaction: ProjectLoadTransaction;
            }) => Promise<boolean>
        >(),
    notifyUser: vi.fn<(message: string, level?: 'info' | 'success' | 'warning' | 'error') => void>(),
    loggerError: vi.fn<(error: Error) => void>(),
}));

vi.mock('../../../../repositories/nativeFileDialog/readNativeFile', () => ({
    readNativeFile: mocks.readNativeFile,
}));

vi.mock('../../saveProject/settleOutgoingProject', () => ({
    settleOutgoingProject: mocks.settleOutgoingProject,
}));

vi.mock('../../helpers/runProjectLoadTransaction', () => ({
    runProjectLoadTransaction: mocks.runProjectLoadTransaction,
}));

vi.mock('../executeProjectImport', () => ({
    executeProjectImport: mocks.executeProjectImport,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: {
        error: mocks.loggerError,
    },
}));

describe('importProjectFromPath', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.runProjectLoadTransaction.mockReturnValue(transactionSentinel);
        mocks.settleOutgoingProject.mockResolvedValue('save-closed-takes');
        mocks.executeProjectImport.mockResolvedValue(true);
    });

    it('rejects non-.sourdaw paths before reading or prompting to replace the open project', async () => {
        await expect(importProjectFromPath('/projects/notes.txt')).resolves.toBe(false);

        expect(mocks.notifyUser).toHaveBeenCalledWith('Invalid project file format', 'error');
        expect(mocks.readNativeFile).not.toHaveBeenCalled();
        expect(mocks.settleOutgoingProject).not.toHaveBeenCalled();
        expect(mocks.executeProjectImport).not.toHaveBeenCalled();
    });

    it('settles the outgoing project first and aborts without replacing when the user chooses stay', async () => {
        const projectFile = new File(['{}'], 'Song.SOURDAW');
        mocks.readNativeFile.mockResolvedValueOnce(projectFile);
        mocks.settleOutgoingProject.mockResolvedValueOnce('stay');

        await expect(importProjectFromPath('/projects/Song.SOURDAW')).resolves.toBe(false);

        expect(mocks.readNativeFile).toHaveBeenCalledWith('/projects/Song.SOURDAW');
        expect(mocks.settleOutgoingProject).toHaveBeenCalledWith({ shouldContinue: expect.any(Function) });
        expect(mocks.runProjectLoadTransaction).not.toHaveBeenCalled();
        expect(mocks.executeProjectImport).not.toHaveBeenCalled();
    });

    it('withdraws without importing when the open project is re-chosen during outgoing settlement', async () => {
        const projectFile = new File(['{}'], 'Song.sourdaw');
        mocks.readNativeFile.mockResolvedValueOnce(projectFile);
        mocks.settleOutgoingProject.mockImplementationOnce(async () => {
            pendingProjectReplacements.withdraw();
            return 'save-closed-takes';
        });

        await expect(importProjectFromPath('/projects/Song.sourdaw')).resolves.toBe(false);

        expect(mocks.runProjectLoadTransaction).not.toHaveBeenCalled();
        expect(mocks.executeProjectImport).not.toHaveBeenCalled();
    });

    it('passes the read file, outgoing settlement choice, and transaction to executeProjectImport', async () => {
        const projectFile = new File(['{}'], 'NewSong.sourdaw');
        mocks.readNativeFile.mockResolvedValueOnce(projectFile);
        mocks.settleOutgoingProject.mockResolvedValueOnce('discard');
        mocks.executeProjectImport.mockResolvedValueOnce(true);

        await expect(importProjectFromPath('/projects/NewSong.sourdaw')).resolves.toBe(true);

        const settleOrder = mocks.settleOutgoingProject.mock.invocationCallOrder[0];
        const executeOrder = mocks.executeProjectImport.mock.invocationCallOrder[0];
        if (settleOrder === undefined || executeOrder === undefined) {
            throw new Error('Expected settleOutgoingProject and executeProjectImport calls');
        }
        expect(settleOrder).toBeLessThan(executeOrder);
        expect(mocks.executeProjectImport).toHaveBeenCalledWith({
            file: projectFile,
            outgoingProject: 'discard',
            isStillChosen: expect.any(Function),
            transaction: transactionSentinel,
        });
    });

    it('notifies and returns false when reading the granted native file fails', async () => {
        mocks.readNativeFile.mockRejectedValueOnce(new Error('permission denied'));

        await expect(importProjectFromPath('/projects/locked.sourdaw')).resolves.toBe(false);

        expect(mocks.notifyUser).toHaveBeenCalledWith('Failed to read project file', 'error');
        expect(mocks.loggerError).toHaveBeenCalledTimes(1);
        expect(mocks.settleOutgoingProject).not.toHaveBeenCalled();
        expect(mocks.executeProjectImport).not.toHaveBeenCalled();
    });
});
