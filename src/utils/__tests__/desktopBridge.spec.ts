import { describe, it, expect, vi, afterEach } from 'vitest';

import {
    createChannel,
    beginExportFile,
    desktopAddPluginFolder,
    desktopCancelPluginScan,
    appendExportFile,
    sealExportFile,
    commitExportFiles,
    abortExportFiles,
    desktopOpenDialog,
    desktopPathJoin,
    desktopPlatform,
    desktopSaveDialog,
    desktopSetZoomFactor,
    desktopSamplesBaseUrl,
    desktopGpuMemoryBudgetBytes,
    desktopTotalMemoryBytes,
    desktopDiagnosticReport,
    desktopAppUpdate,
    desktopSafeStart,
    desktopWindowControls,
    invokeForBinaryResponse,
    invokeWithBinaryBody,
    isDesktopRuntime,
    readFileBytes,
    desktopInvoke,
    desktopListen,
    usesFramelessWindowChrome,
    usesWindowControlsOverlayChrome,
    writeFileBytes,
} from '../desktopBridge';

type MutableWindow = Record<string, unknown>;

const createBridgeMock = (platform = 'linux') => ({
    platform,
    display: {
        setZoomFactor: vi.fn(),
    },
    invoke: vi.fn().mockResolvedValue('bridged'),
    invokeBinary: vi.fn().mockResolvedValue('binary-result'),
    invokeBinaryResponse: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3])),
    listen: vi.fn(),
    stream: vi.fn().mockResolvedValue('streamed'),
    dialog: {
        open: vi.fn().mockResolvedValue('/bridge-picked'),
        save: vi.fn().mockResolvedValue('/bridge-saved'),
        message: vi.fn().mockResolvedValue(undefined),
    },
    pluginFolders: {
        add: vi.fn().mockResolvedValue({ status: 'granted', path: '/bridge-granted' }),
    },
    pluginScan: {
        cancel: vi.fn().mockResolvedValue(true),
    },
    paths: {
        samplesBase: vi.fn().mockResolvedValue('app://sourdaw/samples'),
        join: vi.fn().mockResolvedValue('/bridge-joined'),
    },
    system: {
        totalMemoryBytes: vi.fn().mockResolvedValue(17_179_869_184),
        gpuMemoryBudgetBytes: vi.fn().mockResolvedValue({ state: 'known', bytes: 12_713_115_648 }),
    },
    windowControls: {
        minimize: vi.fn().mockResolvedValue(undefined),
        toggleMaximize: vi.fn().mockResolvedValue(true),
        close: vi.fn().mockResolvedValue(undefined),
        isMaximized: vi.fn().mockResolvedValue(false),
        isHidden: vi.fn().mockResolvedValue(false),
        isFullScreen: vi.fn().mockResolvedValue(true),
        listenFullScreen: vi.fn().mockReturnValue(() => undefined),
        listenMaximized: vi.fn().mockReturnValue(() => undefined),
        listenHidden: vi.fn().mockReturnValue(() => undefined),
    },
    safeStart: {
        getLaunchState: vi.fn().mockResolvedValue({ crashMarker: null, requestedByLaunch: false }),
        dismiss: vi.fn().mockResolvedValue(undefined),
        beginProjectOpen: vi.fn().mockResolvedValue(undefined),
        endProjectOpen: vi.fn().mockResolvedValue(undefined),
        beginPluginLoad: vi.fn().mockResolvedValue(undefined),
        endPluginLoad: vi.fn().mockResolvedValue(undefined),
    },
    diagnosticReport: {
        collect: vi.fn().mockResolvedValue({
            collectedAt: '2027-01-02T00:00:00.000Z',
            appVersion: '0.1.0',
            versions: { electron: '34.0.0', chrome: '132.0.0', node: '22.0.0', v8: '13.0.0' },
            system: {
                platform: 'linux',
                release: '6.0.0',
                arch: 'x64',
                cpuModel: 'Test CPU',
                cpuCores: 4,
                totalMemoryBytes: 17_179_869_184,
                gpuMemoryBudget: { state: 'unknown' },
            },
            crashContext: { crashedPreviously: false, loadingPlugins: [] },
            crashDumps: {
                enabled: false,
                excludedByDefaultReason: 'Excluded',
                dumps: [],
            },
            recentMainErrors: [],
        }),
        save: vi.fn().mockResolvedValue({ status: 'saved', fileName: 'report.txt' }),
    },
    appUpdate: {
        check: vi.fn().mockResolvedValue({ status: 'up-to-date', currentVersion: '0.1.0' }),
        openReleasePage: vi.fn().mockResolvedValue(true),
    },
});

const installBridge = (platform = 'linux'): ReturnType<typeof createBridgeMock> => {
    const bridge = createBridgeMock(platform);
    (window as unknown as MutableWindow).sourdaw = bridge;
    return bridge;
};

/** One second of 48 kHz 16-bit stereo PCM — a small but representative export payload. */
function createRepresentativeAudioBytes(): Uint8Array {
    const bytes = new Uint8Array(48_000 * 2 * 2);
    for (let index = 0; index < bytes.length; index += 1) {
        bytes[index] = (index * 31) % 256;
    }
    return bytes;
}

describe('desktopBridge', () => {
    afterEach(() => {
        delete (window as unknown as MutableWindow).sourdaw;
        vi.clearAllMocks();
    });

    describe('streaming export transactions', () => {
        it('carries the granted path once and then only opaque tokens, with bounded binary chunks', async () => {
            const bridge = installBridge();
            bridge.invoke.mockResolvedValueOnce('native-issued-token');
            const token = await beginExportFile('/picked/mix.wav');
            const backing = new Uint8Array([9, 1, 2, 3, 9]);
            await appendExportFile(token, backing.subarray(1, 4));
            await sealExportFile(token);
            await commitExportFiles([token]);
            await abortExportFiles([token]);
            expect(bridge.invoke.mock.calls).toEqual([
                ['begin_export_file', ['/picked/mix.wav']],
                ['seal_export_file', [token]],
                ['commit_export_files', [[token]]],
                ['abort_export_files', [[token]]],
            ]);
            const [command, metadata, bytes] = bridge.invokeBinary.mock.calls[0]!;
            expect(command).toBe('append_export_file');
            expect(metadata).toEqual([token]);
            expect(bytes).toEqual(new Uint8Array([1, 2, 3]));
            expect(bytes.buffer.byteLength).toBe(3);
        });
        it('refuses an oversized append before native IPC', async () => {
            const bridge = installBridge();
            await expect(appendExportFile('token', new Uint8Array(1024 * 1024 + 1))).rejects.toThrow(
                '1048576-byte IPC limit'
            );
            expect(bridge.invokeBinary).not.toHaveBeenCalled();
        });
        it('refuses a malformed native transaction response', async () => {
            const bridge = installBridge();
            bridge.invoke.mockResolvedValueOnce(null);
            await expect(beginExportFile('/picked/mix.wav')).rejects.toThrow('transaction token');
        });
    });

    describe('runtime detection', () => {
        it('should report no desktop runtime without the preload bridge', () => {
            expect(isDesktopRuntime()).toBe(false);
        });

        it('should report a desktop runtime from window.sourdaw alone', () => {
            installBridge();
            expect(isDesktopRuntime()).toBe(true);
        });
    });

    describe('refusal without the bridge', () => {
        it.each([
            ['desktopInvoke', async () => desktopInvoke('list_directory', { path: '/samples' })],
            ['desktopListen', async () => desktopListen('evt', () => undefined)],
            ['desktopOpenDialog', async () => desktopOpenDialog({ directory: true })],
            ['desktopSaveDialog', async () => desktopSaveDialog({ defaultPath: 'mix.wav' })],
            ['desktopAddPluginFolder', async () => desktopAddPluginFolder()],
            ['desktopPathJoin', async () => desktopPathJoin('/exports', 'mix.wav')],
            ['desktopSamplesBaseUrl', async () => desktopSamplesBaseUrl()],
            ['desktopTotalMemoryBytes', async () => desktopTotalMemoryBytes()],
            ['desktopGpuMemoryBudgetBytes', async () => desktopGpuMemoryBudgetBytes()],
        ])('should refuse %s loudly rather than silently no-op', async (_name, call) => {
            await expect(call()).rejects.toThrow('Sourdaw desktop bridge is not available');
        });

        it('should refuse the synchronous window-control, safe-start, diagnostic-report, and app-update accessors loudly too', () => {
            expect(() => desktopWindowControls()).toThrow('Sourdaw desktop bridge is not available');
            expect(() => desktopSafeStart()).toThrow('Sourdaw desktop bridge is not available');
            expect(() => desktopDiagnosticReport()).toThrow('Sourdaw desktop bridge is not available');
            expect(() => desktopAppUpdate()).toThrow('Sourdaw desktop bridge is not available');
        });

        it('should answer the platform probes without the bridge rather than throwing', () => {
            expect(desktopPlatform()).toBeNull();
            expect(usesFramelessWindowChrome()).toBe(false);
            expect(usesWindowControlsOverlayChrome()).toBe(false);
        });
    });

    describe('window chrome', () => {
        it('should read the platform from the bridge', () => {
            installBridge('linux');
            expect(desktopPlatform()).toBe('linux');
        });

        it('should treat only the linux desktop build as frameless chrome', () => {
            installBridge('linux');
            expect(usesFramelessWindowChrome()).toBe(true);

            installBridge('darwin');
            expect(usesFramelessWindowChrome()).toBe(false);

            installBridge('win32');
            expect(usesFramelessWindowChrome()).toBe(false);
        });

        it('should treat only the darwin desktop build as window-controls-overlay chrome', () => {
            installBridge('darwin');
            expect(usesWindowControlsOverlayChrome()).toBe(true);

            installBridge('linux');
            expect(usesWindowControlsOverlayChrome()).toBe(false);

            installBridge('win32');
            expect(usesWindowControlsOverlayChrome()).toBe(false);
        });

        it('should hand the window-control surface through', async () => {
            const bridge = installBridge();

            await desktopWindowControls().minimize();
            await desktopWindowControls().close();
            await expect(desktopWindowControls().toggleMaximize()).resolves.toBe(true);
            await expect(desktopWindowControls().isMaximized()).resolves.toBe(false);

            expect(bridge.windowControls.minimize).toHaveBeenCalledTimes(1);
            expect(bridge.windowControls.close).toHaveBeenCalledTimes(1);
            expect(bridge.windowControls.toggleMaximize).toHaveBeenCalledTimes(1);
            expect(bridge.windowControls.isMaximized).toHaveBeenCalledTimes(1);
        });

        it('should hand the full-screen query and subscription through', async () => {
            const bridge = installBridge('darwin');
            const listener = vi.fn();

            await expect(desktopWindowControls().isFullScreen()).resolves.toBe(true);
            desktopWindowControls().listenFullScreen(listener);

            expect(bridge.windowControls.isFullScreen).toHaveBeenCalledTimes(1);
            expect(bridge.windowControls.listenFullScreen).toHaveBeenCalledWith(listener);
        });
        it('should hand the safe-start surface through', async () => {
            const bridge = installBridge();

            await expect(desktopSafeStart().getLaunchState()).resolves.toEqual({
                crashMarker: null,
                requestedByLaunch: false,
            });
            await desktopSafeStart().beginProjectOpen({ projectId: 'proj-1', projectName: 'Song' });
            await desktopSafeStart().endProjectOpen();

            expect(bridge.safeStart.getLaunchState).toHaveBeenCalledTimes(1);
            expect(bridge.safeStart.beginProjectOpen).toHaveBeenCalledWith({
                projectId: 'proj-1',
                projectName: 'Song',
            });
            expect(bridge.safeStart.endProjectOpen).toHaveBeenCalledTimes(1);
        });

        it('should hand the diagnostic-report surface through', async () => {
            const bridge = installBridge();

            await expect(desktopDiagnosticReport().collect()).resolves.toMatchObject({ appVersion: '0.1.0' });
            await expect(desktopDiagnosticReport().save('body', 'report.txt')).resolves.toEqual({
                status: 'saved',
                fileName: 'report.txt',
            });

            expect(bridge.diagnosticReport.collect).toHaveBeenCalledTimes(1);
            expect(bridge.diagnosticReport.save).toHaveBeenCalledWith('body', 'report.txt');
        });

        it('should hand the app-update surface through', async () => {
            const bridge = installBridge();
            const releaseUrl = 'https://github.com/jcosta33/sourdaw/releases/tag/v0.2.0';

            await expect(desktopAppUpdate().check({ manual: true })).resolves.toEqual({
                status: 'up-to-date',
                currentVersion: '0.1.0',
            });
            await expect(desktopAppUpdate().openReleasePage(releaseUrl)).resolves.toBe(true);

            expect(bridge.appUpdate.check).toHaveBeenCalledWith({ manual: true });
            expect(bridge.appUpdate.openReleasePage).toHaveBeenCalledWith(releaseUrl);
        });
    });

    describe('display scaling', () => {
        it('hands the zoom factor to the preload display capability', () => {
            const bridge = installBridge();

            desktopSetZoomFactor(1.25);

            expect(bridge.display.setZoomFactor).toHaveBeenCalledWith(1.25);
        });
    });

    describe('named-to-positional argument ordering', () => {
        it('should order load_plugin as (plugin_id, instance_id) — the transposition nothing downstream rejects', async () => {
            const bridge = installBridge();

            const reload = { projectId: 'project', deviceId: 'device', savedStateSha256: 'digest' };
            await desktopInvoke('load_plugin', { instanceId: 'inst-1', reload, pluginId: 'plug-1' });

            expect(bridge.invoke).toHaveBeenCalledWith('load_plugin', ['plug-1', 'inst-1', reload]);
        });

        it('should send a zero-argument command as an empty array', async () => {
            const bridge = installBridge();

            await desktopInvoke('engine_rt_diagnostics');

            expect(bridge.invoke).toHaveBeenCalledWith('engine_rt_diagnostics', []);
        });

        it('passes the exact Crumbs incarnation to native recording', async () => {
            const bridge = installBridge();
            await desktopInvoke('arm_recording', {
                instanceId: 'sampler',
                threshold: 0.1,
                targetPad: 2,
                maxDurationSecs: 60,
                expectedIncarnation: '9007199254740993',
            });
            expect(bridge.invoke).toHaveBeenCalledWith('arm_recording', ['sampler', 0.1, 2, 60, '9007199254740993']);
        });

        it('should refuse a command with no positional mapping', async () => {
            installBridge();

            await expect(desktopInvoke('not_a_command', {})).rejects.toThrow(
                'not_a_command has no positional-argument mapping'
            );
        });

        it('should refuse an argument name the command does not take', async () => {
            installBridge();

            await expect(desktopInvoke('list_directory', { pathh: '/x' })).rejects.toThrow(
                'list_directory does not take an argument named pathh'
            );
        });
    });

    describe('byte payload routing', () => {
        it('should route a trailing byte payload through invokeBinary with the preceding args as meta', async () => {
            const bridge = installBridge();
            const pcm = new Uint8Array([9, 8, 7]);

            await desktopInvoke('register_timeline_sample', {
                sampleId: 'sample-1',
                sampleRate: 48000,
                channels: 2,
                pcm,
            });

            expect(bridge.invokeBinary).toHaveBeenCalledWith('register_timeline_sample', ['sample-1', 48000, 2], pcm);
            expect(bridge.invoke).not.toHaveBeenCalled();
        });

        it('should return the binary command result rather than dropping it', async () => {
            installBridge();

            const result = await desktopInvoke('register_timeline_sample', {
                sampleId: 'sample-1',
                sampleRate: 48000,
                channels: 2,
                pcm: new Uint8Array([1]),
            });

            expect(result).toBe('binary-result');
        });

        it('should refuse bytes anywhere but the final argument', async () => {
            installBridge();

            await expect(
                desktopInvoke('load_sample', {
                    instanceId: new Uint8Array([1]),
                    filePath: '/kick.wav',
                    expectedIncarnation: '1',
                })
            ).rejects.toThrow('load_sample may carry bytes only as its final argument');
        });
    });

    describe('binary body and binary response', () => {
        it('should carry writeFileBytes as invokeBinary with the path as meta', async () => {
            const bridge = installBridge();
            const bytes = new Uint8Array([1, 2, 3]);

            await writeFileBytes({ path: '/Users/josé/Música/kick.wav', bytes });

            expect(bridge.invokeBinary).toHaveBeenCalledWith(
                'write_file_bytes',
                ['/Users/josé/Música/kick.wav'],
                bytes
            );
        });

        it('should send only the view window when handed a subarray of a larger buffer', async () => {
            const bridge = installBridge();
            const backing = new Uint8Array([9, 9, 1, 2, 3, 9, 9]);

            await writeFileBytes({ path: '/exports/slice.wav', bytes: backing.subarray(2, 5) });

            const [, , sent] = bridge.invokeBinary.mock.calls[0] as [string, unknown[], Uint8Array];
            expect(sent).toEqual(new Uint8Array([1, 2, 3]));
            expect(sent.buffer.byteLength).toBe(3);
        });

        it('should send an empty body without throwing when the buffer is empty', async () => {
            const bridge = installBridge();

            await writeFileBytes({ path: '/exports/empty.wav', bytes: new Uint8Array() });

            const [, , sent] = bridge.invokeBinary.mock.calls[0] as [string, unknown[], Uint8Array];
            expect(sent.byteLength).toBe(0);
        });

        it('should enforce the payload ceiling before touching the bridge', async () => {
            const bridge = installBridge();
            const bytes = new Uint8Array();
            Object.defineProperty(bytes, 'byteLength', { value: 1_073_741_825 });

            await expect(writeFileBytes({ path: '/exports/mix.wav', bytes })).rejects.toThrow(
                'write_file_bytes payload exceeds 1073741824-byte IPC limit'
            );
            expect(bridge.invokeBinary).not.toHaveBeenCalled();
        });

        it('should reject an oversized path before handing it to the bridge', async () => {
            const bridge = installBridge();

            await expect(writeFileBytes({ path: `/${'x'.repeat(4096)}`, bytes: new Uint8Array() })).rejects.toThrow(
                'Native file path exceeds 4096-byte IPC limit'
            );
            expect(bridge.invokeBinary).not.toHaveBeenCalled();
        });

        it('should order invokeForBinaryResponse args positionally and return the bridge bytes', async () => {
            const bridge = installBridge();

            const result = await invokeForBinaryResponse({
                command: 'get_plugin_state_bytes',
                args: { instanceId: 'inst-1' },
            });

            expect(bridge.invokeBinaryResponse).toHaveBeenCalledWith('get_plugin_state_bytes', ['inst-1']);
            expect(result).toEqual(new Uint8Array([1, 2, 3]));
        });

        it('should enforce maxBytes on a binary response', async () => {
            const bridge = installBridge();
            bridge.invokeBinaryResponse.mockResolvedValue(new Uint8Array([1, 2, 3, 4]));

            await expect(
                invokeForBinaryResponse({ command: 'read_file_bytes', args: { path: '/x' }, maxBytes: 3 })
            ).rejects.toThrow('read_file_bytes payload exceeds 3-byte IPC limit');
        });

        it('should carry invokeWithBinaryBody meta positionally for an addressed payload', async () => {
            const bridge = installBridge();
            const state = new Uint8Array([5, 6]);

            await invokeWithBinaryBody({
                command: 'set_plugin_state_bytes',
                bytes: state,
                positionalMeta: ['inst-1'],
            });

            expect(bridge.invokeBinary).toHaveBeenCalledWith('set_plugin_state_bytes', ['inst-1'], state);
        });

        it('should carry a representative export buffer out and back byte-for-byte', async () => {
            const bridge = installBridge();
            const original = createRepresentativeAudioBytes();

            await writeFileBytes({ path: '/exports/mix.wav', bytes: original });
            const [, , sent] = bridge.invokeBinary.mock.calls[0] as [string, unknown[], Uint8Array];

            bridge.invokeBinaryResponse.mockResolvedValue(sent);
            const readBack = await readFileBytes({ path: '/exports/mix.wav' });

            expect(readBack).toEqual(original);
        });
    });

    describe('event listening', () => {
        it('should deliver the envelope shape and return the unsubscribe', async () => {
            const bridge = installBridge();
            const unsubscribe = vi.fn();
            bridge.listen.mockReturnValue(unsubscribe);
            const handler = vi.fn();

            const unlisten = await desktopListen('plugin-latency-changed', handler);

            const [eventName, bridgeCallback] = bridge.listen.mock.calls[0] as [string, (payload: unknown) => void];
            expect(eventName).toBe('plugin-latency-changed');

            bridgeCallback({ instance_id: 'inst-1', latency_ms: 64 });
            expect(handler).toHaveBeenCalledWith({
                event: 'plugin-latency-changed',
                payload: { instance_id: 'inst-1', latency_ms: 64 },
            });

            unlisten();
            expect(unsubscribe).toHaveBeenCalledTimes(1);
        });
    });

    describe('streamed commands', () => {
        it('should route a channel-carrying invoke through stream, dispatching to the current onmessage', async () => {
            const bridge = installBridge();
            const received: unknown[] = [];

            const channel = await createChannel<{ sequence: number }>();
            channel.onmessage = (event) => {
                received.push(event);
            };

            bridge.stream.mockImplementation(
                async (_command: string, _args: readonly unknown[], onEvent: (payload: unknown) => void) => {
                    onEvent({ sequence: 0 });
                    onEvent({ sequence: 1 });
                    return 'streamed';
                }
            );

            const result = await desktopInvoke('provider_gateway_request', {
                requestId: 'req-1',
                sessionId: 'sess-1',
                operation: 'request',
                body: null,
                onEvent: channel,
            });

            expect(result).toBe('streamed');
            const [command, positional] = bridge.stream.mock.calls[0] as [string, unknown[], unknown];
            expect(command).toBe('provider_gateway_request');
            expect(positional).toEqual(['req-1', 'sess-1', 'request', null]);
            expect(received).toEqual([{ sequence: 0 }, { sequence: 1 }]);
            expect(bridge.invoke).not.toHaveBeenCalled();
        });
    });

    describe('dialogs and paths', () => {
        it('should route the dialogs through the bridge', async () => {
            const bridge = installBridge();

            await desktopOpenDialog({ directory: true, multiple: false, title: 'Pick' });
            await desktopSaveDialog({ defaultPath: 'mix.wav' });

            expect(bridge.dialog.open).toHaveBeenCalledWith({ directory: true, multiple: false, title: 'Pick' });
            expect(bridge.dialog.save).toHaveBeenCalledWith({ defaultPath: 'mix.wav' });
        });

        it('should ask the bridge to pick and grant a plugin folder, sending nothing', async () => {
            const bridge = installBridge();

            await expect(desktopAddPluginFolder()).resolves.toEqual({ status: 'granted', path: '/bridge-granted' });
            expect(bridge.pluginFolders.add.mock.calls).toEqual([[]]);
        });

        it('should join paths through the bridge', async () => {
            const bridge = installBridge();

            await desktopPathJoin('/exports', 'mix.wav');

            expect(bridge.paths.join).toHaveBeenCalledWith('/exports', 'mix.wav');
        });

        it('should answer the samples base URL from the bridge', async () => {
            const bridge = installBridge();

            await expect(desktopSamplesBaseUrl()).resolves.toBe('app://sourdaw/samples');
            expect(bridge.paths.samplesBase).toHaveBeenCalledTimes(1);
        });

        it('should answer the machine total memory from the bridge', async () => {
            const bridge = installBridge();

            await expect(desktopTotalMemoryBytes()).resolves.toBe(17_179_869_184);
            expect(bridge.system.totalMemoryBytes).toHaveBeenCalledTimes(1);
        });

        it('should answer a known GPU memory budget as its byte count', async () => {
            const bridge = installBridge();

            await expect(desktopGpuMemoryBudgetBytes()).resolves.toBe(12_713_115_648);
            expect(bridge.system.gpuMemoryBudgetBytes).toHaveBeenCalledTimes(1);
        });

        it('should answer an unknown GPU memory budget as null', async () => {
            const bridge = installBridge();
            bridge.system.gpuMemoryBudgetBytes.mockResolvedValue({ state: 'unknown' });

            await expect(desktopGpuMemoryBudgetBytes()).resolves.toBeNull();
        });

        it('should delegate plugin scan cancellation and return false when pluginScan is absent', async () => {
            const bridge = installBridge();
            await expect(desktopCancelPluginScan()).resolves.toBe(true);
            expect(bridge.pluginScan.cancel).toHaveBeenCalledTimes(1);

            const bridgeWithoutCancel = createBridgeMock();
            delete (bridgeWithoutCancel as { pluginScan?: unknown }).pluginScan;
            (window as unknown as MutableWindow).sourdaw = bridgeWithoutCancel;
            await expect(desktopCancelPluginScan()).resolves.toBe(false);
        });
    });
});
