import { beforeEach, describe, expect, it, vi } from 'vitest';

const bridgeMocks = vi.hoisted(() => ({
    beginExportFile: vi.fn(),
    appendExportFile: vi.fn(),
    sealExportFile: vi.fn(),
    commitExportFiles: vi.fn(),
    abortExportFiles: vi.fn(),
    isNativeAvailable: vi.fn(),
    warn: vi.fn(),
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: bridgeMocks.warn, error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('#/utils/desktopBridge', () => ({
    beginExportFile: bridgeMocks.beginExportFile,
    appendExportFile: bridgeMocks.appendExportFile,
    sealExportFile: bridgeMocks.sealExportFile,
    commitExportFiles: bridgeMocks.commitExportFiles,
    abortExportFiles: bridgeMocks.abortExportFiles,
}));

vi.mock('../helpers', () => ({
    isNativeAvailable: bridgeMocks.isNativeAvailable,
}));

import { saveProjectToFile } from '../saveProjectToFile';

describe('saveProjectToFile', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        bridgeMocks.isNativeAvailable.mockReturnValue(true);
        bridgeMocks.beginExportFile.mockResolvedValue('tok-1');
        bridgeMocks.appendExportFile.mockResolvedValue(undefined);
        bridgeMocks.sealExportFile.mockResolvedValue(undefined);
        bridgeMocks.commitExportFiles.mockResolvedValue(undefined);
        bridgeMocks.abortExportFiles.mockResolvedValue(undefined);
    });

    it('streams chunks <= 512 KiB through begin -> append -> seal -> commit', async () => {
        const largeChunk = new Uint8Array(new ArrayBuffer(1200 * 1024));
        largeChunk.fill(7);

        const outcome = await saveProjectToFile(
            '/tmp/out.sourdaw',
            async (sink) => {
                await sink(largeChunk);
            },
            () => true
        );

        expect(outcome).toBe('written');
        expect(bridgeMocks.beginExportFile).toHaveBeenCalledExactlyOnceWith('/tmp/out.sourdaw');
        const appended = bridgeMocks.appendExportFile.mock.calls as Array<[string, Uint8Array]>;
        expect(appended).toHaveLength(3);
        expect(appended.every(([token, bytes]) => token === 'tok-1' && bytes.byteLength <= 512 * 1024)).toBe(true);
        expect(appended.reduce((sum, [, bytes]) => sum + bytes.byteLength, 0)).toBe(largeChunk.byteLength);
        expect(bridgeMocks.sealExportFile).toHaveBeenCalledExactlyOnceWith('tok-1');
        expect(bridgeMocks.commitExportFiles).toHaveBeenCalledExactlyOnceWith(['tok-1']);
        expect(bridgeMocks.abortExportFiles).not.toHaveBeenCalled();
    });

    it('rejects stale authority before begin without opening a native export transaction', async () => {
        const writeBundle = vi.fn();

        const outcome = await saveProjectToFile('/tmp/out.sourdaw', writeBundle, () => false);

        expect(outcome).toBe('rejected-stale');
        expect(bridgeMocks.beginExportFile).not.toHaveBeenCalled();
        expect(writeBundle).not.toHaveBeenCalled();
        expect(bridgeMocks.abortExportFiles).not.toHaveBeenCalled();
    });

    it.each([
        { point: 'after-begin', expectedAppendCalls: 0, expectedSealCalls: 0 },
        { point: 'mid-chunk', expectedAppendCalls: 1, expectedSealCalls: 0 },
        { point: 'before-seal', expectedAppendCalls: 1, expectedSealCalls: 0 },
        { point: 'before-commit', expectedAppendCalls: 1, expectedSealCalls: 1 },
    ] as const)(
        'aborts the native transaction when authority turns stale $point',
        async ({ point, expectedAppendCalls, expectedSealCalls }) => {
            let shouldWrite = true;
            if (point === 'after-begin') {
                bridgeMocks.beginExportFile.mockImplementationOnce(async () => {
                    shouldWrite = false;
                    return 'tok-1';
                });
            }
            if (point === 'mid-chunk' || point === 'before-seal') {
                bridgeMocks.appendExportFile.mockImplementationOnce(async () => {
                    shouldWrite = false;
                });
            }
            if (point === 'before-commit') {
                bridgeMocks.sealExportFile.mockImplementationOnce(async () => {
                    shouldWrite = false;
                });
            }

            const payload =
                point === 'mid-chunk' ? new Uint8Array(new ArrayBuffer(700 * 1024)) : new Uint8Array([1, 2, 3]);
            const outcome = await saveProjectToFile(
                '/tmp/out.sourdaw',
                async (sink) => {
                    await sink(payload);
                },
                () => shouldWrite
            );

            expect(outcome).toBe('rejected-stale');
            expect(bridgeMocks.appendExportFile).toHaveBeenCalledTimes(expectedAppendCalls);
            expect(bridgeMocks.sealExportFile).toHaveBeenCalledTimes(expectedSealCalls);
            expect(bridgeMocks.abortExportFiles).toHaveBeenCalledExactlyOnceWith(['tok-1']);
            expect(bridgeMocks.commitExportFiles).not.toHaveBeenCalled();
        }
    );

    it('aborts and rethrows write failures without letting abort failure mask the original error', async () => {
        const writeFailure = new Error('native disk full');
        const abortFailure = new Error('abort failed');
        bridgeMocks.appendExportFile.mockRejectedValueOnce(writeFailure);
        bridgeMocks.abortExportFiles.mockRejectedValueOnce(abortFailure);

        await expect(
            saveProjectToFile(
                '/tmp/out.sourdaw',
                async (sink) => {
                    await sink(new Uint8Array([1, 2, 3]));
                },
                () => true
            )
        ).rejects.toThrow(writeFailure);

        expect(bridgeMocks.abortExportFiles).toHaveBeenCalledExactlyOnceWith(['tok-1']);
        expect(bridgeMocks.commitExportFiles).not.toHaveBeenCalled();
        expect(bridgeMocks.warn).toHaveBeenCalledWith(
            '[saveProjectToFile] Failed to abort native export transaction',
            expect.objectContaining({ path: '/tmp/out.sourdaw', abortError: abortFailure })
        );
    });
});
