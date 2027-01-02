import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type ScannedPlugin } from '../../../../models/ScannedPlugin';
import { type PluginScanAttempt } from '../../../../repositories/pluginBridge/scanPlugins';
import { type ScanResult } from '../../../../repositories/pluginBridge/types';
import { type PluginScanState } from '../../../../stores/pluginScanStore';
import { cancelPluginScan } from '../cancelPluginScan';
import { startPluginScan } from '../startPluginScan';

function makePlugin(overrides: Partial<ScannedPlugin> = {}): ScannedPlugin {
    return {
        id: 'plugin-id',
        name: 'Plugin',
        vendor: 'Vendor',
        format: 'clap',
        category: 'effect',
        path: '/plugins/plugin.clap',
        version: '1.0.0',
        descriptor_id: 'com.test.plugin',
        num_inputs: 2,
        num_outputs: 2,
        num_parameters: 8,
        has_custom_ui: false,
        ...overrides,
    };
}

function makeState(overrides: Partial<PluginScanState> = {}): PluginScanState {
    return {
        scanPaths: [],
        isScanning: false,
        scanProgress: null,
        scannedPlugins: [],
        errors: [],
        notices: [],
        lastScanTime: null,
        quarantined: [],
        grantedFolders: [],
        ...overrides,
    };
}

function makeResult(overrides: Partial<ScanResult> = {}): ScanResult {
    return {
        plugins: [],
        errors: [],
        notices: [],
        scan_duration_ms: 0,
        quarantined: [],
        complete: true,
        scanned_paths: [],
        ...overrides,
    };
}

function createDeferred<T>() {
    let resolveDeferred = (_value: T): void => {};
    let rejectDeferred = (_reason?: unknown): void => {};
    const promise = new Promise<T>((resolve, reject) => {
        resolveDeferred = resolve;
        rejectDeferred = reject;
    });
    return { promise, resolve: resolveDeferred, reject: rejectDeferred };
}

const mocks = vi.hoisted(() => {
    const storeRef: { value: PluginScanState } = {
        value: {
            scanPaths: [],
            isScanning: false,
            scanProgress: null,
            scannedPlugins: [],
            errors: [],
            notices: [],
            lastScanTime: null,
            quarantined: [],
            grantedFolders: [],
        },
    };
    return {
        storeRef,
        set: vi.fn<typeof import('../../../../stores/pluginScanStore').pluginScanStore.set>(),
        update: vi.fn<typeof import('../../../../stores/pluginScanStore').pluginScanStore.update>(),
        scanPlugins: vi.fn<typeof import('../../../../repositories/pluginBridge/scanPlugins').scanPlugins>(),
        cancelNativeScan:
            vi.fn<typeof import('../../../../repositories/pluginBridge/cancelPluginScan').cancelPluginScan>(),
        getDefaultPluginPaths:
            vi.fn<typeof import('../../../../repositories/pluginBridge/getDefaultPluginPaths').getDefaultPluginPaths>(),
        isScanPathAuthorized:
            vi.fn<typeof import('../../../../repositories/pluginBridge/isScanPathAuthorized').isScanPathAuthorized>(),
        getPluginFolderGrants:
            vi.fn<typeof import('../../../../repositories/pluginBridge/getPluginFolderGrants').getPluginFolderGrants>(),
    };
});

vi.mock('../../../../stores/pluginScanStore', () => ({
    pluginScanStore: {
        get value() {
            return mocks.storeRef.value;
        },
        set: mocks.set,
        update: mocks.update,
    },
}));

vi.mock('../../../../repositories/pluginBridge/scanPlugins', () => ({
    scanPlugins: mocks.scanPlugins,
}));

vi.mock('../../../../repositories/pluginBridge/cancelPluginScan', () => ({
    cancelPluginScan: mocks.cancelNativeScan,
}));

vi.mock('../../../../repositories/pluginBridge/getDefaultPluginPaths', () => ({
    getDefaultPluginPaths: mocks.getDefaultPluginPaths,
}));

vi.mock('../../../../repositories/pluginBridge/isScanPathAuthorized', () => ({
    isScanPathAuthorized: mocks.isScanPathAuthorized,
}));

vi.mock('../../../../repositories/pluginBridge/getPluginFolderGrants', () => ({
    getPluginFolderGrants: mocks.getPluginFolderGrants,
}));

describe('startPluginScan chunking and cancellation', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.storeRef.value = makeState();
        mocks.set.mockImplementation((value) => {
            if (value !== null) {
                mocks.storeRef.value = value;
            }
        });
        mocks.update.mockImplementation((updater) => {
            const next = updater(mocks.storeRef.value);
            mocks.set(next);
        });
        mocks.getDefaultPluginPaths.mockResolvedValue(['/default/path']);
        mocks.isScanPathAuthorized.mockResolvedValue(true);
        mocks.getPluginFolderGrants.mockResolvedValue([]);
        mocks.cancelNativeScan.mockResolvedValue(true);
    });

    it('loops across chunks past 256 plugins, reports progress, and deduplicates first-seen identities', async () => {
        const makeBatch = (start: number, count: number) =>
            Array.from({ length: count }, (_, idx) => {
                const index = start + idx;
                return makePlugin({
                    id: `id-${index}`,
                    name: `Plugin ${index}`,
                    descriptor_id: `com.vendor.p${index}`,
                    path: `/default/path/P${index}.clap`,
                });
            });

        const duplicateCopy = makePlugin({
            id: 'dup-id',
            name: 'Duplicate Copy',
            descriptor_id: 'com.vendor.p0',
            path: '/default/path/Dup.clap',
        });

        const c1 = makeBatch(0, 64);
        const c2 = makeBatch(64, 64);
        const c3 = makeBatch(128, 64);
        const c4 = makeBatch(192, 64);
        const c5 = [...makeBatch(256, 44), duplicateCopy];

        mocks.scanPlugins
            .mockResolvedValueOnce({
                ran: true,
                result: makeResult({
                    plugins: c1,
                    errors: ['Plugin scan time limit exceeded'],
                    complete: false,
                    scanned_paths: c1.map((p) => p.path),
                    total_candidates: 300,
                    scanned_candidates: 64,
                    next_offset: 64,
                }),
            })
            .mockResolvedValueOnce({
                ran: true,
                result: makeResult({
                    plugins: c2,
                    complete: false,
                    scanned_paths: c2.map((p) => p.path),
                    total_candidates: 300,
                    scanned_candidates: 128,
                    next_offset: 128,
                }),
            })
            .mockResolvedValueOnce({
                ran: true,
                result: makeResult({
                    plugins: c3,
                    complete: false,
                    scanned_paths: c3.map((p) => p.path),
                    total_candidates: 300,
                    scanned_candidates: 192,
                    next_offset: 192,
                }),
            })
            .mockResolvedValueOnce({
                ran: true,
                result: makeResult({
                    plugins: c4,
                    complete: false,
                    scanned_paths: c4.map((p) => p.path),
                    total_candidates: 300,
                    scanned_candidates: 256,
                    next_offset: 256,
                }),
            })
            .mockResolvedValueOnce({
                ran: true,
                result: makeResult({
                    plugins: c5,
                    complete: true,
                    scanned_paths: c5.map((p) => p.path),
                    total_candidates: 300,
                    scanned_candidates: 300,
                }),
            });

        await startPluginScan();

        expect(mocks.scanPlugins).toHaveBeenNthCalledWith(1, ['/default/path']);
        expect(mocks.scanPlugins).toHaveBeenNthCalledWith(2, ['/default/path'], false, 64);
        expect(mocks.scanPlugins).toHaveBeenNthCalledWith(3, ['/default/path'], false, 128);
        expect(mocks.scanPlugins).toHaveBeenNthCalledWith(4, ['/default/path'], false, 192);
        expect(mocks.scanPlugins).toHaveBeenNthCalledWith(5, ['/default/path'], false, 256);

        const progressUpdates = mocks.set.mock.calls
            .map(([state]) => state?.scanProgress)
            .filter((progress) => progress !== null && progress !== undefined);
        expect(progressUpdates).toEqual([
            { scanned: 64, total: 300 },
            { scanned: 128, total: 300 },
            { scanned: 192, total: 300 },
            { scanned: 256, total: 300 },
        ]);

        const finalState = mocks.storeRef.value;
        expect(finalState.isScanning).toBe(false);
        expect(finalState.scanProgress).toBeNull();
        expect(finalState.scanComplete).toBe(true);
        expect(finalState.errors).toEqual([]);
        expect(finalState.scannedPlugins).toHaveLength(300);
        expect(finalState.scannedPlugins.find((p) => p.descriptor_id === 'com.vendor.p0')?.id).toBe('id-0');
    });

    it('stops between chunks when cancelPluginScan is called and preserves unreached plugins', async () => {
        const unreached = makePlugin({
            id: 'unreached-id',
            descriptor_id: 'com.vendor.unreached',
            path: '/other/Unreached.clap',
        });
        const chunk1Plugin = makePlugin({
            id: 'chunk1-id',
            descriptor_id: 'com.vendor.c1',
            path: '/default/path/C1.clap',
        });
        mocks.storeRef.value = makeState({ scannedPlugins: [unreached] });

        const chunk1Deferred = createDeferred<PluginScanAttempt>();
        mocks.scanPlugins.mockReturnValueOnce(chunk1Deferred.promise);

        const scanPromise = startPluginScan();
        await vi.waitFor(() => expect(mocks.scanPlugins).toHaveBeenCalledTimes(1));

        await expect(cancelPluginScan()).resolves.toBe(true);
        expect(mocks.cancelNativeScan).toHaveBeenCalledTimes(1);

        chunk1Deferred.resolve({
            ran: true,
            result: makeResult({
                plugins: [chunk1Plugin],
                complete: false,
                scanned_paths: [chunk1Plugin.path],
                total_candidates: 128,
                scanned_candidates: 64,
                next_offset: 64,
            }),
        });
        await scanPromise;

        expect(mocks.scanPlugins).toHaveBeenCalledTimes(1);
        expect(mocks.storeRef.value.isScanning).toBe(false);
        expect(mocks.storeRef.value.scanProgress).toBeNull();
        expect(mocks.storeRef.value.scanComplete).toBe(false);
        expect(mocks.storeRef.value.errors).toEqual([]);
        expect(mocks.storeRef.value.notices).toContain('Plugin scan cancelled');
        expect(mocks.storeRef.value.scannedPlugins).toEqual([unreached, chunk1Plugin]);
    });

    it('handles mid-chunk rejection after cancelPluginScan without losing chunk 1 or unreached plugins', async () => {
        const unreached = makePlugin({
            id: 'unreached-id',
            descriptor_id: 'com.vendor.unreached',
            path: '/other/Unreached.clap',
        });
        const chunk1Plugin = makePlugin({
            id: 'chunk1-id',
            descriptor_id: 'com.vendor.c1',
            path: '/default/path/C1.clap',
        });
        mocks.storeRef.value = makeState({ scannedPlugins: [unreached] });

        const chunk2Deferred = createDeferred<PluginScanAttempt>();
        mocks.scanPlugins
            .mockResolvedValueOnce({
                ran: true,
                result: makeResult({
                    plugins: [chunk1Plugin],
                    complete: false,
                    scanned_paths: [chunk1Plugin.path],
                    total_candidates: 128,
                    scanned_candidates: 64,
                    next_offset: 64,
                }),
            })
            .mockReturnValueOnce(chunk2Deferred.promise);

        const scanPromise = startPluginScan();
        await vi.waitFor(() => expect(mocks.scanPlugins).toHaveBeenCalledTimes(2));

        await expect(cancelPluginScan()).resolves.toBe(true);
        chunk2Deferred.reject(new Error('Plugin scan cancelled'));
        await scanPromise;

        expect(mocks.storeRef.value.isScanning).toBe(false);
        expect(mocks.storeRef.value.scanProgress).toBeNull();
        expect(mocks.storeRef.value.scanComplete).toBe(false);
        expect(mocks.storeRef.value.errors).toEqual([]);
        expect(mocks.storeRef.value.notices).toContain('Plugin scan cancelled');
        expect(mocks.storeRef.value.scannedPlugins).toEqual([unreached, chunk1Plugin]);
    });

    it('settles as cancelled when cancelled pre-chunk-1 even if no paths are configured', async () => {
        const unreached = makePlugin({
            id: 'unreached-id',
            descriptor_id: 'com.vendor.unreached',
            path: '/other/Unreached.clap',
        });
        mocks.storeRef.value = makeState({ scannedPlugins: [unreached] });
        const pathsDeferred = createDeferred<string[]>();
        mocks.getDefaultPluginPaths.mockReturnValueOnce(pathsDeferred.promise);

        const scanPromise = startPluginScan();
        await vi.waitFor(() => expect(mocks.getDefaultPluginPaths).toHaveBeenCalledTimes(1));

        await expect(cancelPluginScan()).resolves.toBe(true);
        pathsDeferred.resolve([]);
        await scanPromise;

        expect(mocks.scanPlugins).not.toHaveBeenCalled();
        expect(mocks.storeRef.value.isScanning).toBe(false);
        expect(mocks.storeRef.value.scanProgress).toBeNull();
        expect(mocks.storeRef.value.scanComplete).toBe(false);
        expect(mocks.storeRef.value.errors).toEqual([]);
        expect(mocks.storeRef.value.notices).toContain('Plugin scan cancelled');
        expect(mocks.storeRef.value.scannedPlugins).toEqual([unreached]);
    });

    it('preserves chunk 1 and unreached plugins when chunk 2 returns ran: false', async () => {
        const unreached = makePlugin({
            id: 'unreached-id',
            descriptor_id: 'com.vendor.unreached',
            path: '/other/Unreached.clap',
        });
        const chunk1Plugin = makePlugin({
            id: 'chunk1-id',
            descriptor_id: 'com.vendor.c1',
            path: '/default/path/C1.clap',
        });
        mocks.storeRef.value = makeState({ scannedPlugins: [unreached] });

        mocks.scanPlugins
            .mockResolvedValueOnce({
                ran: true,
                result: makeResult({
                    plugins: [chunk1Plugin],
                    complete: false,
                    scanned_paths: [chunk1Plugin.path],
                    total_candidates: 128,
                    scanned_candidates: 64,
                    next_offset: 64,
                }),
            })
            .mockResolvedValueOnce({ ran: false, reason: 'Plugin scanning requires the desktop app' });

        await startPluginScan();

        expect(mocks.storeRef.value.isScanning).toBe(false);
        expect(mocks.storeRef.value.scanProgress).toBeNull();
        expect(mocks.storeRef.value.scanComplete).toBe(false);
        expect(mocks.storeRef.value.errors).toEqual(['Plugin scanning requires the desktop app']);
        expect(mocks.storeRef.value.scannedPlugins).toEqual([unreached, chunk1Plugin]);
    });

    it('preserves chunk 1 and unreached plugins when chunk 2 throws without cancellation', async () => {
        const unreached = makePlugin({
            id: 'unreached-id',
            descriptor_id: 'com.vendor.unreached',
            path: '/other/Unreached.clap',
        });
        const chunk1Plugin = makePlugin({
            id: 'chunk1-id',
            descriptor_id: 'com.vendor.c1',
            path: '/default/path/C1.clap',
        });
        mocks.storeRef.value = makeState({ scannedPlugins: [unreached] });

        mocks.scanPlugins
            .mockResolvedValueOnce({
                ran: true,
                result: makeResult({
                    plugins: [chunk1Plugin],
                    complete: false,
                    scanned_paths: [chunk1Plugin.path],
                    total_candidates: 128,
                    scanned_candidates: 64,
                    next_offset: 64,
                }),
            })
            .mockRejectedValueOnce(new Error('The plugin scan worker exited before it answered'));

        await startPluginScan();

        expect(mocks.storeRef.value.isScanning).toBe(false);
        expect(mocks.storeRef.value.scanProgress).toBeNull();
        expect(mocks.storeRef.value.scanComplete).toBe(false);
        expect(mocks.storeRef.value.errors).toEqual(['The plugin scan worker exited before it answered']);
        expect(mocks.storeRef.value.scannedPlugins).toEqual([unreached, chunk1Plugin]);
    });
});
