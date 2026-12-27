import { beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import {
    pendingProjectReplacements,
    pickFiles,
    runProjectLoadTransaction,
    saveProjectBeforeReplacement,
} from '#/modules/Project/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { importDawProject } from '../importDawProject';
import { pickAndImportDawProject } from '../pickAndImportDawProject';

const mocks = vi.hoisted(() => ({
    withdrawals: { count: 0 },
    transactions: { latestId: 0, latestPreparedId: 0, activeId: 0 },
    projectStore: { value: { loading: false } },
    projectLoadFailureStore: { value: null },
    notifyUser: vi.fn(),
    logger: { warn: vi.fn() },
}));

// The registry's contract, kept behind plain functions: a withdrawal turns
// false every check captured before it. Importing the real module would cross
// the Project barrel, which loads half the app.
vi.mock('#/modules/Project/useCases', () => ({
    pendingProjectReplacements: {
        capture: () => {
            const captured = mocks.withdrawals.count;
            return () => mocks.withdrawals.count === captured;
        },
        withdraw: () => {
            mocks.withdrawals.count += 1;
        },
    },
    pickFiles: vi.fn(),
    runProjectLoadTransaction: vi.fn(),
    saveProjectBeforeReplacement: vi.fn(),
}));

vi.mock('#/modules/Project/stores', () => ({
    projectStore: mocks.projectStore,
    projectLoadFailureStore: mocks.projectLoadFailureStore,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: mocks.logger,
}));

vi.mock('../importDawProject', () => ({
    importDawProject: vi.fn(),
}));

function createMockTransaction() {
    const id = ++mocks.transactions.latestId;
    let abandoned = false;
    let prepared = false;
    return {
        prepare: vi.fn(async () => {
            if (abandoned || id < mocks.transactions.latestPreparedId) {
                return false;
            }
            mocks.transactions.latestPreparedId = id;
            prepared = true;
            return true;
        }),
        activate: vi.fn(() => {
            if (
                !prepared ||
                abandoned ||
                id < mocks.transactions.activeId ||
                id !== mocks.transactions.latestPreparedId
            ) {
                return false;
            }
            mocks.transactions.activeId = id;
            return true;
        }),
        abandon: vi.fn(() => {
            abandoned = true;
        }),
        canActivate: vi.fn(
            () => !abandoned && id >= mocks.transactions.activeId && id >= mocks.transactions.latestPreparedId
        ),
        isCurrent: vi.fn(
            () =>
                !abandoned && id > 0 && id === mocks.transactions.activeId && id === mocks.transactions.latestPreparedId
        ),
        signal: new AbortController().signal,
    };
}

describe('pickAndImportDawProject', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.withdrawals.count = 0;
        mocks.transactions.latestId = 0;
        mocks.transactions.latestPreparedId = 0;
        mocks.transactions.activeId = 0;
        mocks.projectStore.value = { loading: false };
        mocks.projectLoadFailureStore.value = null;
        vi.mocked(runProjectLoadTransaction).mockImplementation(createMockTransaction);
        vi.mocked(saveProjectBeforeReplacement).mockResolvedValue('save-closed-takes');
        vi.mocked(importDawProject).mockResolvedValue({ ok: true, warnings: [] });
    });

    it('returns false without importing when the file picker is cancelled', async () => {
        vi.mocked(pickFiles).mockResolvedValue(null);

        await expect(pickAndImportDawProject()).resolves.toBe(false);

        expect(runProjectLoadTransaction).not.toHaveBeenCalled();
        expect(saveProjectBeforeReplacement).not.toHaveBeenCalled();
        expect(importDawProject).not.toHaveBeenCalled();
    });

    it('pre-saves the open project, then imports the picked file with the allocated transaction', async () => {
        vi.mocked(pickFiles).mockResolvedValue([new File([new Uint8Array([1, 2, 3])], 'song.dawproject')]);

        await expect(pickAndImportDawProject()).resolves.toBe(true);

        const transaction = vi.mocked(runProjectLoadTransaction).mock.results[0]?.value;
        expect(transaction).toBeDefined();
        expect(runProjectLoadTransaction).toHaveBeenCalledWith({ trackPrePrepareIntent: true });
        expect(saveProjectBeforeReplacement).toHaveBeenCalledWith({ shouldContinue: expect.any(Function) });
        expect(importDawProject).toHaveBeenCalledWith({
            buffer: expect.any(ArrayBuffer),
            fileName: 'song.dawproject',
            outgoingProject: 'save-closed-takes',
            shouldProceed: expect.any(Function),
            transaction,
        });
    });

    // Choosing the open project's Recent entry while the import is pending
    // withdraws it, so the session stays in the project the user chose last.
    it('does not import once a pre-save that the open project choice outlasted finishes', async () => {
        vi.mocked(pickFiles).mockResolvedValue([new File([new Uint8Array([1])], 'song.dawproject')]);
        const save = Promise.withResolvers<'discard'>();
        vi.mocked(saveProjectBeforeReplacement).mockReturnValueOnce(save.promise);

        const importOperation = pickAndImportDawProject();
        await vi.waitFor(() => expect(saveProjectBeforeReplacement).toHaveBeenCalledOnce());
        pendingProjectReplacements.withdraw();
        save.resolve('discard');

        await expect(importOperation).resolves.toBe(false);
        expect(importDawProject).not.toHaveBeenCalled();
    });

    it('hands the import a check that the open project choice turns false', async () => {
        vi.mocked(pickFiles).mockResolvedValue([new File([new Uint8Array([1])], 'song.dawproject')]);

        await pickAndImportDawProject();

        const shouldProceed = vi.mocked(importDawProject).mock.calls[0]?.[0].shouldProceed;
        expect(shouldProceed?.()).toBe(true);
        pendingProjectReplacements.withdraw();
        expect(shouldProceed?.()).toBe(false);
    });

    it('hands the import a check that a second pick turns false even while held in pre-save', async () => {
        const firstFile = new File([new Uint8Array([1])], 'first.dawproject');
        const secondFile = new File([new Uint8Array([2])], 'second.dawproject');
        vi.mocked(pickFiles).mockResolvedValueOnce([firstFile]).mockResolvedValueOnce([secondFile]);
        const secondSave = Promise.withResolvers<'save-closed-takes'>();
        vi.mocked(saveProjectBeforeReplacement)
            .mockResolvedValueOnce('save-closed-takes')
            .mockReturnValueOnce(secondSave.promise);

        await expect(pickAndImportDawProject()).resolves.toBe(true);
        const shouldProceed = vi.mocked(importDawProject).mock.calls[0]?.[0].shouldProceed;
        expect(shouldProceed?.()).toBe(true);

        const secondImport = pickAndImportDawProject();
        await vi.waitFor(() => expect(saveProjectBeforeReplacement).toHaveBeenCalledTimes(2));

        expect(shouldProceed?.()).toBe(false);

        secondSave.resolve('save-closed-takes');
        await expect(secondImport).resolves.toBe(true);
    });

    it('refuses a second pick without cancelling an active loading replacement', async () => {
        const firstFile = new File([new Uint8Array([1])], 'first.dawproject');
        const secondFile = new File([new Uint8Array([2])], 'second.dawproject');
        vi.mocked(pickFiles).mockResolvedValueOnce([firstFile]).mockResolvedValueOnce([secondFile]);
        const deferredImport = Promise.withResolvers<{ ok: boolean; warnings: [] }>();
        vi.mocked(importDawProject).mockReturnValueOnce(deferredImport.promise);

        const firstImport = pickAndImportDawProject();
        await vi.waitFor(() => expect(importDawProject).toHaveBeenCalledTimes(1));
        const shouldProceed = vi.mocked(importDawProject).mock.calls[0]?.[0].shouldProceed;
        expect(shouldProceed?.()).toBe(true);

        mocks.projectStore.value = { loading: true };
        await expect(pickAndImportDawProject()).resolves.toBe(false);

        expect(runProjectLoadTransaction).toHaveBeenCalledTimes(1);
        expect(saveProjectBeforeReplacement).toHaveBeenCalledTimes(1);
        expect(shouldProceed?.()).toBe(true);

        deferredImport.resolve({ ok: true, warnings: [] });
        await expect(firstImport).resolves.toBe(true);
    });

    it('returns false when the import does not commit', async () => {
        vi.mocked(pickFiles).mockResolvedValue([new File([new Uint8Array([1])], 'song.dawproject')]);
        vi.mocked(importDawProject).mockResolvedValue({ ok: false, warnings: [] });

        await expect(pickAndImportDawProject()).resolves.toBe(false);
    });

    // Issue 3694: the import replaces the open project, so Cancel after a
    // failed save, or one that resolved with the project still dirty (a plugin
    // capture rejected before commit), must refuse the replacement entirely.
    it('refuses the import when the user cancels after the pre-switch save', async () => {
        vi.mocked(pickFiles).mockResolvedValue([new File([new Uint8Array([1])], 'song.dawproject')]);
        vi.mocked(saveProjectBeforeReplacement).mockResolvedValue('stay');

        await expect(pickAndImportDawProject()).resolves.toBe(false);

        const transaction = vi.mocked(runProjectLoadTransaction).mock.results[0]?.value;
        expect(transaction).toBeDefined();
        expect(transaction.abandon).toHaveBeenCalledOnce();
        expect(importDawProject).not.toHaveBeenCalled();
    });

    it('abandons and notifies an error when saveProjectBeforeReplacement rejects while current', async () => {
        const failure = new Error('pre-save crashed');
        vi.mocked(pickFiles).mockResolvedValue([new File([new Uint8Array([1])], 'song.dawproject')]);
        vi.mocked(saveProjectBeforeReplacement).mockRejectedValueOnce(failure);

        await expect(pickAndImportDawProject()).resolves.toBe(false);

        const transaction = vi.mocked(runProjectLoadTransaction).mock.results[0]?.value;
        expect(transaction).toBeDefined();
        expect(transaction.abandon).toHaveBeenCalledOnce();
        expect(importDawProject).not.toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledWith(
            'Failed to save open project before importing DAWproject file',
            'error'
        );
        expect(logger.warn).toHaveBeenCalledWith('[pickAndImportDawProject] pre-save failure', failure);
    });

    it.each(['superseded', 'withdrawn'] as const)(
        'abandons quietly without notifying when saveProjectBeforeReplacement rejects after %s',
        async (reason) => {
            const file = new File([new Uint8Array([1])], 'song.dawproject');
            const save = Promise.withResolvers<'save-closed-takes'>();
            vi.mocked(pickFiles).mockResolvedValue([file]);
            vi.mocked(saveProjectBeforeReplacement).mockReturnValueOnce(save.promise);

            const importOperation = pickAndImportDawProject();
            await vi.waitFor(() => expect(saveProjectBeforeReplacement).toHaveBeenCalledOnce());
            const transaction = vi.mocked(runProjectLoadTransaction).mock.results[0]?.value;
            expect(transaction).toBeDefined();

            if (reason === 'superseded') {
                const successor = runProjectLoadTransaction();
                await successor.prepare();
            } else {
                pendingProjectReplacements.withdraw();
            }
            const failure = new Error('late pre-save failure');
            save.reject(failure);

            await expect(importOperation).resolves.toBe(false);
            expect(transaction.abandon).toHaveBeenCalledOnce();
            expect(importDawProject).not.toHaveBeenCalled();
            expect(notifyUser).not.toHaveBeenCalled();
            expect(logger.warn).toHaveBeenCalledWith('[pickAndImportDawProject] pre-save failure', failure);
        }
    );

    it("imports discarding the outgoing project when the user chose Don't Save", async () => {
        vi.mocked(pickFiles).mockResolvedValue([new File([new Uint8Array([1])], 'song.dawproject')]);
        vi.mocked(saveProjectBeforeReplacement).mockResolvedValue('discard');

        await expect(pickAndImportDawProject()).resolves.toBe(true);

        expect(vi.mocked(importDawProject).mock.calls[0]?.[0].outgoingProject).toBe('discard');
    });

    it('refuses file read and import when superseded by a newer transaction during pre-save', async () => {
        const file = new File([new Uint8Array([1])], 'song.dawproject');
        const readBuffer = vi.spyOn(file, 'arrayBuffer');
        vi.mocked(pickFiles).mockResolvedValue([file]);
        const save = Promise.withResolvers<'save-closed-takes'>();
        vi.mocked(saveProjectBeforeReplacement).mockReturnValueOnce(save.promise);

        const importOperation = pickAndImportDawProject();
        await vi.waitFor(() => expect(saveProjectBeforeReplacement).toHaveBeenCalledOnce());
        const transaction = vi.mocked(runProjectLoadTransaction).mock.results[0]?.value;
        expect(transaction).toBeDefined();

        // Simulate a newer project load superseding this transaction during pre-save.
        const successor = runProjectLoadTransaction();
        await successor.prepare();
        save.resolve('save-closed-takes');

        await expect(importOperation).resolves.toBe(false);
        expect(readBuffer).not.toHaveBeenCalled();
        expect(importDawProject).not.toHaveBeenCalled();
        expect(transaction.abandon).toHaveBeenCalledOnce();
    });

    it('refuses import when superseded by a newer transaction during delayed file.arrayBuffer()', async () => {
        const file = new File([new Uint8Array([1])], 'song.dawproject');
        const read = Promise.withResolvers<ArrayBuffer>();
        const readBuffer = vi.spyOn(file, 'arrayBuffer').mockReturnValueOnce(read.promise);
        vi.mocked(pickFiles).mockResolvedValue([file]);

        const importOperation = pickAndImportDawProject();
        await vi.waitFor(() => expect(readBuffer).toHaveBeenCalledOnce());
        const transaction = vi.mocked(runProjectLoadTransaction).mock.results[0]?.value;
        expect(transaction).toBeDefined();

        // Simulate a newer project load superseding this transaction while reading bytes.
        const successor = runProjectLoadTransaction();
        await successor.prepare();
        read.resolve(new Uint8Array([1, 2, 3]).buffer);

        await expect(importOperation).resolves.toBe(false);
        expect(importDawProject).not.toHaveBeenCalled();
        expect(transaction.abandon).toHaveBeenCalledOnce();
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('refuses import when withdrawn via pendingProjectReplacements during delayed file.arrayBuffer()', async () => {
        const file = new File([new Uint8Array([1])], 'song.dawproject');
        const read = Promise.withResolvers<ArrayBuffer>();
        const readBuffer = vi.spyOn(file, 'arrayBuffer').mockReturnValueOnce(read.promise);
        vi.mocked(pickFiles).mockResolvedValue([file]);

        const importOperation = pickAndImportDawProject();
        await vi.waitFor(() => expect(readBuffer).toHaveBeenCalledOnce());
        const transaction = vi.mocked(runProjectLoadTransaction).mock.results[0]?.value;
        expect(transaction).toBeDefined();

        pendingProjectReplacements.withdraw();
        read.resolve(new Uint8Array([1, 2, 3]).buffer);

        await expect(importOperation).resolves.toBe(false);
        expect(importDawProject).not.toHaveBeenCalled();
        expect(transaction.abandon).toHaveBeenCalledOnce();
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('abandons and notifies an error when file.arrayBuffer() rejects while current', async () => {
        const file = new File([new Uint8Array([1])], 'song.dawproject');
        const failure = new Error('disk read failed');
        vi.spyOn(file, 'arrayBuffer').mockRejectedValueOnce(failure);
        vi.mocked(pickFiles).mockResolvedValue([file]);

        await expect(pickAndImportDawProject()).resolves.toBe(false);

        const transaction = vi.mocked(runProjectLoadTransaction).mock.results[0]?.value;
        expect(transaction).toBeDefined();
        expect(transaction.abandon).toHaveBeenCalledOnce();
        expect(importDawProject).not.toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('disk read failed'), 'error');
        expect(logger.warn).toHaveBeenCalledWith('[pickAndImportDawProject] file read failure', failure);
    });

    it.each(['superseded', 'withdrawn'] as const)(
        'abandons quietly without notifying when file.arrayBuffer() rejects after %s',
        async (reason) => {
            const file = new File([new Uint8Array([1])], 'song.dawproject');
            const read = Promise.withResolvers<ArrayBuffer>();
            const readBuffer = vi.spyOn(file, 'arrayBuffer').mockReturnValueOnce(read.promise);
            vi.mocked(pickFiles).mockResolvedValue([file]);

            const importOperation = pickAndImportDawProject();
            await vi.waitFor(() => expect(readBuffer).toHaveBeenCalledOnce());
            const transaction = vi.mocked(runProjectLoadTransaction).mock.results[0]?.value;
            expect(transaction).toBeDefined();

            if (reason === 'superseded') {
                const successor = runProjectLoadTransaction();
                await successor.prepare();
            } else {
                pendingProjectReplacements.withdraw();
            }
            const failure = new Error('late read failure');
            read.reject(failure);

            await expect(importOperation).resolves.toBe(false);
            expect(transaction.abandon).toHaveBeenCalledOnce();
            expect(importDawProject).not.toHaveBeenCalled();
            expect(notifyUser).not.toHaveBeenCalled();
            expect(logger.warn).toHaveBeenCalledWith('[pickAndImportDawProject] file read failure', failure);
        }
    );

    it('refuses file read and import before the second pick finishes pre-save or prepares', async () => {
        const firstFile = new File([new Uint8Array([1])], 'first.dawproject');
        const firstReadBuffer = vi.spyOn(firstFile, 'arrayBuffer');
        const secondFile = new File([new Uint8Array([2, 3])], 'second.dawproject');
        vi.mocked(pickFiles).mockResolvedValueOnce([firstFile]).mockResolvedValueOnce([secondFile]);
        const firstSave = Promise.withResolvers<'save-closed-takes'>();
        const secondSave = Promise.withResolvers<'save-closed-takes'>();
        vi.mocked(saveProjectBeforeReplacement)
            .mockReturnValueOnce(firstSave.promise)
            .mockReturnValueOnce(secondSave.promise);

        const firstImport = pickAndImportDawProject();
        await vi.waitFor(() => expect(saveProjectBeforeReplacement).toHaveBeenCalledTimes(1));
        const firstTransaction = vi.mocked(runProjectLoadTransaction).mock.results[0]?.value;
        expect(firstTransaction).toBeDefined();

        const secondImport = pickAndImportDawProject();
        await vi.waitFor(() => expect(saveProjectBeforeReplacement).toHaveBeenCalledTimes(2));
        const secondTransaction = vi.mocked(runProjectLoadTransaction).mock.results[1]?.value;
        expect(secondTransaction).toBeDefined();
        expect(secondTransaction.prepare).not.toHaveBeenCalled();

        firstSave.resolve('save-closed-takes');
        await expect(firstImport).resolves.toBe(false);
        expect(firstReadBuffer).not.toHaveBeenCalled();
        expect(firstTransaction.abandon).toHaveBeenCalledOnce();
        expect(importDawProject).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();

        secondSave.resolve('save-closed-takes');
        await expect(secondImport).resolves.toBe(true);
        expect(importDawProject).toHaveBeenCalledTimes(1);
        expect(vi.mocked(importDawProject).mock.calls[0]?.[0]).toMatchObject({
            fileName: 'second.dawproject',
            transaction: secondTransaction,
        });
    });

    it('refuses delayed file.arrayBuffer() import before the second pick finishes pre-save or prepares', async () => {
        const firstFile = new File([new Uint8Array([1])], 'first.dawproject');
        const firstRead = Promise.withResolvers<ArrayBuffer>();
        const firstReadBuffer = vi.spyOn(firstFile, 'arrayBuffer').mockReturnValueOnce(firstRead.promise);
        const secondFile = new File([new Uint8Array([2, 3])], 'second.dawproject');
        vi.mocked(pickFiles).mockResolvedValueOnce([firstFile]).mockResolvedValueOnce([secondFile]);
        const secondSave = Promise.withResolvers<'save-closed-takes'>();
        vi.mocked(saveProjectBeforeReplacement)
            .mockResolvedValueOnce('save-closed-takes')
            .mockReturnValueOnce(secondSave.promise);

        const firstImport = pickAndImportDawProject();
        await vi.waitFor(() => expect(firstReadBuffer).toHaveBeenCalledOnce());
        const firstTransaction = vi.mocked(runProjectLoadTransaction).mock.results[0]?.value;
        expect(firstTransaction).toBeDefined();

        const secondImport = pickAndImportDawProject();
        await vi.waitFor(() => expect(saveProjectBeforeReplacement).toHaveBeenCalledTimes(2));
        const secondTransaction = vi.mocked(runProjectLoadTransaction).mock.results[1]?.value;
        expect(secondTransaction).toBeDefined();
        expect(secondTransaction.prepare).not.toHaveBeenCalled();

        firstRead.resolve(new Uint8Array([1]).buffer);
        await expect(firstImport).resolves.toBe(false);
        expect(firstTransaction.abandon).toHaveBeenCalledOnce();
        expect(importDawProject).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();

        secondSave.resolve('save-closed-takes');
        await expect(secondImport).resolves.toBe(true);
        expect(importDawProject).toHaveBeenCalledTimes(1);
        expect(vi.mocked(importDawProject).mock.calls[0]?.[0]).toMatchObject({
            fileName: 'second.dawproject',
            transaction: secondTransaction,
        });
    });
});
