import { describe, expect, it, vi } from 'vitest';

import { registerDiagnosticReportChannels } from '../appIpc.js';
import { type RendererIpc } from '../bridge.js';
import {
    DIAGNOSTIC_REPORT_COLLECT_CHANNEL,
    DIAGNOSTIC_REPORT_SAVE_CHANNEL,
    type DiagnosticReportShellSnapshot,
} from '../channels.js';
import { CRASH_DUMPS_EXCLUDED_REASON } from '../crashDumps.js';
import { createDiagnosticReportBridge } from '../diagnosticReportBridge.js';

import type { IpcMainLike, SenderFrameCarrier } from '../router.js';
import type { SaveDialogReturnValue } from 'electron';

const APP_FRAME: SenderFrameCarrier = { senderFrame: { url: 'app://sourdaw/index.html' } };
const FOREIGN_FRAME: SenderFrameCarrier = { senderFrame: { url: 'https://evil.example/' } };
const isTrustedFrameUrl = (url: string | undefined): boolean => url === APP_FRAME.senderFrame?.url;

type Handler = (event: SenderFrameCarrier, ...args: readonly unknown[]) => unknown;

const sampleSnapshot = (): DiagnosticReportShellSnapshot => ({
    collectedAt: '2027-01-02T00:00:00.000Z',
    appVersion: '0.1.0',
    versions: { electron: '34.0.0', chrome: '132.0.0', node: '22.0.0', v8: '13.0.0' },
    system: {
        platform: 'darwin',
        release: '24.0.0',
        arch: 'arm64',
        cpuModel: 'Apple M3',
        cpuCores: 8,
        totalMemoryBytes: 17_179_869_184,
        gpuMemoryBudget: { state: 'known', bytes: 12_000_000_000 },
    },
    crashContext: {
        crashedPreviously: true,
        startedAt: '2027-01-01T23:55:00.000Z',
        projectOpen: true,
        loadingPlugins: [{ instanceId: 'inst-1', pluginId: 'vst3:crash', pluginName: 'CrashPlug' }],
    },
    crashDumps: {
        enabled: true,
        excludedByDefaultReason: CRASH_DUMPS_EXCLUDED_REASON,
        dumps: [{ fileName: 'dump-1.dmp', sizeBytes: 4096, modifiedAt: '2027-01-01T23:55:05.000Z' }],
    },
    recentMainErrors: [{ timestamp: '2027-01-01T23:55:01.000Z', level: 'error', message: '[shell] crashed' }],
});

const setup = (saveDialogResult: SaveDialogReturnValue = { canceled: true, filePath: '' }) => {
    const handlers = new Map<string, Handler>();
    const ipcMain: IpcMainLike = { handle: (channel, listener) => handlers.set(channel, listener) };
    const collectSnapshot = vi.fn(sampleSnapshot);
    const showSaveDialog = vi.fn(async () => saveDialogResult);
    const writeTextFile = vi.fn(async () => undefined);

    registerDiagnosticReportChannels({
        ipcMain,
        isTrustedFrameUrl,
        collectSnapshot,
        dialogs: { showSaveDialog },
        writeTextFile,
    });

    const bridgeIpc: RendererIpc = {
        invoke: async (channel, ...args) => {
            const handler = handlers.get(channel);
            if (handler === undefined) {
                throw new Error(`Missing handler for ${channel}`);
            }
            return handler(APP_FRAME, ...args);
        },
        on: vi.fn(),
    };

    return {
        handlers,
        collectSnapshot,
        showSaveDialog,
        writeTextFile,
        bridge: createDiagnosticReportBridge(bridgeIpc),
    };
};

describe('diagnosticReportChannels and bridge', () => {
    it('rejects untrusted sender frames on collect and save', () => {
        const { handlers, collectSnapshot, showSaveDialog } = setup();

        expect(() => handlers.get(DIAGNOSTIC_REPORT_COLLECT_CHANNEL)?.(FOREIGN_FRAME)).toThrow(/not the application/u);
        expect(() => handlers.get(DIAGNOSTIC_REPORT_SAVE_CHANNEL)?.(FOREIGN_FRAME, 'report')).toThrow(
            /not the application/u
        );
        expect(collectSnapshot).not.toHaveBeenCalled();
        expect(showSaveDialog).not.toHaveBeenCalled();
    });

    it('collects and validates a shell snapshot through the bridge', async () => {
        const { bridge } = setup();

        await expect(bridge.collect()).resolves.toEqual(sampleSnapshot());
    });

    it('returns cancelled when the native save dialog is cancelled without writing a file', async () => {
        const { bridge, writeTextFile } = setup({ canceled: true, filePath: '' });

        await expect(bridge.save('Diagnostic body')).resolves.toEqual({ status: 'cancelled' });
        expect(writeTextFile).not.toHaveBeenCalled();
    });

    it('sanitizes defaultFileName, writes UTF-8 text, and returns only the basename when saved', async () => {
        const { bridge, showSaveDialog, writeTextFile } = setup({
            canceled: false,
            filePath: '/Users/alice/Desktop/sourdaw-report.txt',
        });

        await expect(bridge.save('Diagnostic body', '../../evil name')).resolves.toEqual({
            status: 'saved',
            fileName: 'sourdaw-report.txt',
        });
        expect(showSaveDialog).toHaveBeenCalledWith({
            title: 'Save Diagnostic Report',
            defaultPath: 'evil-name.txt',
            filters: [{ name: 'Text Files', extensions: ['txt'] }],
        });
        expect(writeTextFile).toHaveBeenCalledWith('/Users/alice/Desktop/sourdaw-report.txt', 'Diagnostic body');
    });

    it('rejects empty, non-string, or oversized report payloads before opening a dialog', async () => {
        const { bridge, showSaveDialog, writeTextFile } = setup({
            canceled: false,
            filePath: '/tmp/out.txt',
        });

        await expect(bridge.save('')).rejects.toThrow(TypeError);
        await expect(bridge.save('   ')).rejects.toThrow(TypeError);
        await expect(bridge.save(123 as unknown as string)).rejects.toThrow(TypeError);
        await expect(bridge.save('a'.repeat(2 * 1024 * 1024 + 1))).rejects.toThrow(RangeError);
        expect(showSaveDialog).not.toHaveBeenCalled();
        expect(writeTextFile).not.toHaveBeenCalled();
    });

    it('rejects malformed bridge responses on collect and save', async () => {
        const badBridge = createDiagnosticReportBridge({
            invoke: async () => ({ bad: true }),
            on: vi.fn(),
        });

        await expect(badBridge.collect()).rejects.toThrow(TypeError);
        await expect(badBridge.save('ok')).rejects.toThrow(TypeError);
    });
});
