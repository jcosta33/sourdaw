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
    transactions: { latestId: 0 },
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
    return {
        prepare: vi.fn(async () => !abandoned && id === mocks.transactions.latestId),
        activate: vi.fn(() => !abandoned && id === mocks.transactions.latestId),
        abandon: vi.fn(() => {
            abandoned = true;
        }),
        canActivate: vi.fn(() => !abandoned && id >= mocks.transactions.latestId),
        isCurrent: vi.fn(() => !abandoned && id === mocks.transactions.latestId),
        signal: new AbortController().signal,
    };
}

describe('pickAndImportDawProject', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.withdrawals.count = 0;
        mocks.transactions.latestId = 0;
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
        expect(saveProjectBeforeReplacement).toHaveBeenCalledTimes(1);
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

        expect(importDawProject).not.toHaveBeenCalled();
    });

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
        runProjectLoadTransaction();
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
        runProjectLoadTransaction();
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
                runProjectLoadTransaction();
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
});
