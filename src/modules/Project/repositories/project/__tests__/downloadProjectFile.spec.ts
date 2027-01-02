import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { desktopSaveDialog, isDesktopRuntime } from '#/utils/desktopBridge';

import { saveProjectToFile } from '../../nativeProjectFiles/saveProjectToFile';
import { downloadProjectFile, MAX_IN_MEMORY_EXPORT_BYTES } from '../downloadProjectFile';

import type { PortableBundleByteSink } from '../../../models/PortableProjectBundle';

vi.mock('#/utils/desktopBridge', () => ({
    isDesktopRuntime: vi.fn(),
    desktopSaveDialog: vi.fn(),
}));

vi.mock('../../nativeProjectFiles/saveProjectToFile', () => ({
    saveProjectToFile: vi.fn(),
}));

function createDeferred<Value>(): {
    promise: Promise<Value>;
    reject: (reason?: unknown) => void;
    resolve: (value: Value) => void;
} {
    let rejectDeferred!: (reason?: unknown) => void;
    let resolveDeferred!: (value: Value) => void;
    const promise = new Promise<Value>((resolve, reject) => {
        resolveDeferred = resolve;
        rejectDeferred = reject;
    });
    return { promise, reject: rejectDeferred, resolve: resolveDeferred };
}

function makeWriteBundle(payload = new Uint8Array([1, 2, 3, 4])) {
    return vi.fn(async (sink: PortableBundleByteSink) => {
        await sink(payload);
    });
}

describe('downloadProjectFile', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(saveProjectToFile).mockResolvedValue('written');
        vi.stubGlobal('URL', {
            createObjectURL: vi.fn(() => 'blob:url'),
            revokeObjectURL: vi.fn(),
        });
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it('rejects stale authority at entry before any platform side effect', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);
        const writeBundle = makeWriteBundle();
        const shouldWrite = vi.fn(() => false);

        await expect(downloadProjectFile({ projectName: 'Test Project', shouldWrite, writeBundle })).resolves.toEqual({
            status: 'rejected-stale',
        });

        expect(shouldWrite).toHaveBeenCalledOnce();
        expect(isDesktopRuntime).not.toHaveBeenCalled();
        expect(desktopSaveDialog).not.toHaveBeenCalled();
        expect(saveProjectToFile).not.toHaveBeenCalled();
        expect(writeBundle).not.toHaveBeenCalled();
    });

    it('streams through saveProjectToFile on desktop', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopSaveDialog).mockResolvedValue('/path/to/save.sourdaw');
        const writeBundle = makeWriteBundle();
        const shouldWrite = () => true;

        const outcome = await downloadProjectFile({ projectName: 'Test Project', shouldWrite, writeBundle });

        expect(desktopSaveDialog).toHaveBeenCalled();
        expect(saveProjectToFile).toHaveBeenCalledWith('/path/to/save.sourdaw', writeBundle, shouldWrite);
        expect(outcome).toEqual({ status: 'written', fileName: 'save.sourdaw' });
    });

    it('rejects a desktop write when authority changes during the save dialog', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        const dialog = createDeferred<string | null>();
        vi.mocked(desktopSaveDialog).mockReturnValue(dialog.promise);
        let shouldWrite = true;

        const download = downloadProjectFile({
            projectName: 'Test Project',
            shouldWrite: () => shouldWrite,
            writeBundle: makeWriteBundle(),
        });
        await vi.waitFor(() => {
            expect(desktopSaveDialog).toHaveBeenCalledTimes(1);
        });
        shouldWrite = false;
        dialog.resolve('/path/to/stale.sourdaw');

        await expect(download).resolves.toEqual({ status: 'rejected-stale' });
        expect(saveProjectToFile).not.toHaveBeenCalled();
    });

    it('reports a cancelled desktop save dialog without writing', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopSaveDialog).mockResolvedValue(null);

        await expect(
            downloadProjectFile({
                projectName: 'Test Project',
                shouldWrite: () => true,
                writeBundle: makeWriteBundle(),
            })
        ).resolves.toEqual({ status: 'cancelled' });

        expect(saveProjectToFile).not.toHaveBeenCalled();
    });

    it('streams chunks directly into showSaveFilePicker writable on web', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);
        const mockWritable = { write: vi.fn(), close: vi.fn(), abort: vi.fn() };
        const showSaveFilePicker = vi.fn().mockResolvedValue({
            name: 'picked.sourdaw',
            createWritable: vi.fn().mockResolvedValue(mockWritable),
        });
        vi.stubGlobal('showSaveFilePicker', showSaveFilePicker);
        const chunk = new Uint8Array([9, 8, 7]);

        const outcome = await downloadProjectFile({
            projectName: 'Test Project',
            shouldWrite: () => true,
            writeBundle: makeWriteBundle(chunk),
        });

        expect(showSaveFilePicker).toHaveBeenCalled();
        expect(mockWritable.write).toHaveBeenCalledWith(chunk);
        expect(mockWritable.close).toHaveBeenCalled();
        expect(outcome).toEqual({ status: 'written', fileName: 'picked.sourdaw' });
    });

    it('does not fall back to anchor download when writable.write fails', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);
        const diskError = new Error('disk full');
        const mockWritable = {
            write: vi.fn().mockRejectedValue(diskError),
            close: vi.fn(),
            abort: vi.fn().mockResolvedValue(undefined),
        };
        vi.stubGlobal(
            'showSaveFilePicker',
            vi.fn().mockResolvedValue({ createWritable: vi.fn().mockResolvedValue(mockWritable) })
        );

        await expect(
            downloadProjectFile({
                projectName: 'Test Project',
                shouldWrite: () => true,
                writeBundle: makeWriteBundle(),
            })
        ).rejects.toThrow(diskError);

        expect(mockWritable.abort).toHaveBeenCalledOnce();
        expect(mockWritable.close).not.toHaveBeenCalled();
        expect(URL.createObjectURL).not.toHaveBeenCalled();
    });

    it('rejects a web write when authority changes during the save picker', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);
        const createWritable = vi.fn();
        const picker = createDeferred<{ createWritable: typeof createWritable }>();
        const showSaveFilePicker = vi.fn().mockReturnValue(picker.promise);
        vi.stubGlobal('showSaveFilePicker', showSaveFilePicker);
        let shouldWrite = true;

        const download = downloadProjectFile({
            projectName: 'Test Project',
            shouldWrite: () => shouldWrite,
            writeBundle: makeWriteBundle(),
        });
        await vi.waitFor(() => {
            expect(showSaveFilePicker).toHaveBeenCalledTimes(1);
        });
        shouldWrite = false;
        picker.resolve({ createWritable });

        await expect(download).resolves.toEqual({ status: 'rejected-stale' });
        expect(createWritable).not.toHaveBeenCalled();
    });

    it('aborts a web write when authority changes while writing a chunk', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);
        const writeResult = createDeferred<void>();
        const writable = {
            write: vi.fn().mockReturnValue(writeResult.promise),
            close: vi.fn(),
            abort: vi.fn().mockResolvedValue(undefined),
        };
        vi.stubGlobal(
            'showSaveFilePicker',
            vi.fn().mockResolvedValue({ createWritable: vi.fn().mockResolvedValue(writable) })
        );
        let shouldWrite = true;

        const download = downloadProjectFile({
            projectName: 'Test Project',
            shouldWrite: () => shouldWrite,
            writeBundle: makeWriteBundle(),
        });
        await vi.waitFor(() => {
            expect(writable.write).toHaveBeenCalledTimes(1);
        });
        shouldWrite = false;
        writeResult.resolve();

        await expect(download).resolves.toEqual({ status: 'rejected-stale' });
        expect(writable.abort).toHaveBeenCalledTimes(1);
        expect(writable.close).not.toHaveBeenCalled();
    });

    it('reports a cancelled web picker without falling back to a download', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);
        const cancellation = new Error('cancelled');
        cancellation.name = 'AbortError';
        vi.stubGlobal('showSaveFilePicker', vi.fn().mockRejectedValue(cancellation));

        await expect(
            downloadProjectFile({
                projectName: 'Test Project',
                shouldWrite: () => true,
                writeBundle: makeWriteBundle(),
            })
        ).resolves.toEqual({ status: 'cancelled' });

        expect(URL.createObjectURL).not.toHaveBeenCalled();
    });

    it('falls back to bounded Blob anchor download when picker is missing or fails to open', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);
        const mockAnchor = { click: vi.fn(), style: {}, href: '', download: '' };
        // @ts-expect-error Electron's DOM augmentation adds a createElement("webview") overload this mock does not satisfy
        vi.spyOn(document, 'createElement').mockReturnValue(mockAnchor as unknown as HTMLElement);
        vi.spyOn(document.body, 'appendChild').mockImplementation(() => mockAnchor as unknown as Node);
        vi.spyOn(document.body, 'removeChild').mockImplementation(() => mockAnchor as unknown as Node);

        const outcome = await downloadProjectFile({
            projectName: 'Test Project',
            shouldWrite: () => true,
            writeBundle: makeWriteBundle(),
        });

        expect(mockAnchor.click).toHaveBeenCalled();
        expect(mockAnchor.download).toBe('Test_Project.sourdaw');
        expect(outcome).toEqual({ status: 'written', fileName: 'Test_Project.sourdaw' });

        vi.runAllTimers();
        expect(document.body.removeChild).toHaveBeenCalled();
        expect(URL.revokeObjectURL).toHaveBeenCalled();
    });

    it('rejects a web write when authority changes while creating the writable target', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);
        const writable = { write: vi.fn(), close: vi.fn(), abort: vi.fn() };
        const createWritable = createDeferred<typeof writable>();
        vi.stubGlobal(
            'showSaveFilePicker',
            vi.fn().mockResolvedValue({ createWritable: vi.fn().mockReturnValue(createWritable.promise) })
        );
        let shouldWrite = true;

        const download = downloadProjectFile({
            projectName: 'Test Project',
            shouldWrite: () => shouldWrite,
            writeBundle: makeWriteBundle(),
        });
        await vi.waitFor(() => {
            expect(window).toHaveProperty('showSaveFilePicker');
        });
        shouldWrite = false;
        createWritable.resolve(writable);

        await expect(download).resolves.toEqual({ status: 'rejected-stale' });
        expect(writable.write).not.toHaveBeenCalled();
        expect(writable.close).not.toHaveBeenCalled();
    });

    it('falls back to anchor download when showSaveFilePicker fails with a non-AbortError', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);
        vi.stubGlobal('showSaveFilePicker', vi.fn().mockRejectedValue(new TypeError('picker unsupported')));
        const mockAnchor = { click: vi.fn(), style: {}, href: '', download: '' };
        // @ts-expect-error Electron's DOM augmentation adds a createElement("webview") overload this mock does not satisfy
        vi.spyOn(document, 'createElement').mockReturnValue(mockAnchor as unknown as HTMLElement);
        vi.spyOn(document.body, 'appendChild').mockImplementation(() => mockAnchor as unknown as Node);
        vi.spyOn(document.body, 'removeChild').mockImplementation(() => mockAnchor as unknown as Node);

        const outcome = await downloadProjectFile({
            projectName: 'Test Project',
            shouldWrite: () => true,
            writeBundle: makeWriteBundle(),
        });

        expect(outcome).toEqual({ status: 'written', fileName: 'Test_Project.sourdaw' });
        expect(mockAnchor.click).toHaveBeenCalledOnce();
    });

    it('rejects fallback download when authority changes while the picker fails', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);
        const picker = createDeferred<FileSystemFileHandle>();
        vi.stubGlobal('showSaveFilePicker', vi.fn().mockReturnValue(picker.promise));
        let shouldWrite = true;

        const download = downloadProjectFile({
            projectName: 'Test Project',
            shouldWrite: () => shouldWrite,
            writeBundle: makeWriteBundle(),
        });
        await vi.waitFor(() => {
            expect(window).toHaveProperty('showSaveFilePicker');
        });
        shouldWrite = false;
        picker.reject(new TypeError('picker crashed'));

        await expect(download).resolves.toEqual({ status: 'rejected-stale' });
        expect(URL.createObjectURL).not.toHaveBeenCalled();
    });

    it('aborts a web write when authority changes before writable.close()', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);
        let shouldWrite = true;
        const writable = {
            write: vi.fn().mockImplementation(async () => {
                shouldWrite = false;
            }),
            close: vi.fn(),
            abort: vi.fn().mockResolvedValue(undefined),
        };
        vi.stubGlobal(
            'showSaveFilePicker',
            vi.fn().mockResolvedValue({ createWritable: vi.fn().mockResolvedValue(writable) })
        );

        await expect(
            downloadProjectFile({
                projectName: 'Test Project',
                shouldWrite: () => shouldWrite,
                writeBundle: makeWriteBundle(),
            })
        ).resolves.toEqual({ status: 'rejected-stale' });

        expect(writable.abort).toHaveBeenCalledOnce();
        expect(writable.close).not.toHaveBeenCalled();
    });

    it('rejects the web anchor fallback when streamed bytes exceed MAX_IN_MEMORY_EXPORT_BYTES with structured details', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);
        const oversizedBytes = MAX_IN_MEMORY_EXPORT_BYTES + 1;
        const hugeFakeChunk = { byteLength: oversizedBytes } as Uint8Array<ArrayBuffer>;

        let caught: unknown;
        try {
            await downloadProjectFile({
                projectName: 'Huge Project',
                shouldWrite: () => true,
                writeBundle: async (sink) => {
                    await sink(hugeFakeChunk);
                },
            });
        } catch (error) {
            caught = error;
        }

        expect(caught).toMatchObject({
            name: 'ProjectFileTooLargeError',
            reason: 'in-memory-download',
            limitBytes: MAX_IN_MEMORY_EXPORT_BYTES,
            actualBytes: oversizedBytes,
        });
        expect(URL.createObjectURL).not.toHaveBeenCalled();
    });

    it('streams chunks exceeding 2 GiB through showSaveFilePicker without throwing', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);
        const mockWritable = { write: vi.fn(), close: vi.fn(), abort: vi.fn() };
        vi.stubGlobal(
            'showSaveFilePicker',
            vi.fn().mockResolvedValue({
                name: 'streaming-3g.sourdaw',
                createWritable: vi.fn().mockResolvedValue(mockWritable),
            })
        );

        const chunkA = { byteLength: 1024 * 1024 * 1024 } as Uint8Array<ArrayBuffer>;
        const chunkB = { byteLength: 1024 * 1024 * 1024 } as Uint8Array<ArrayBuffer>;
        const chunkC = { byteLength: 512 * 1024 * 1024 } as Uint8Array<ArrayBuffer>;

        const outcome = await downloadProjectFile({
            projectName: 'Streaming 2.5 GiB Project',
            shouldWrite: () => true,
            writeBundle: async (sink) => {
                await sink(chunkA);
                await sink(chunkB);
                await sink(chunkC);
            },
        });

        expect(outcome).toEqual({ status: 'written', fileName: 'streaming-3g.sourdaw' });
        expect(mockWritable.write).toHaveBeenCalledTimes(3);
        expect(mockWritable.close).toHaveBeenCalledOnce();
    });
});
