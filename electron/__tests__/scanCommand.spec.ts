import { describe, expect, it, vi } from 'vitest';

import { registerScanCommand } from '../appIpc.js';
import { PLUGIN_SCAN_CANCEL_CHANNEL } from '../channels.js';
import { commandChannel, SCAN_PLUGINS } from '../commands.js';

import type { IpcMainLike, SenderFrameCarrier } from '../router.js';
import type { ScanSupervisor } from '../scan.js';

vi.mock('electron', () => ({
    app: { isPackaged: false, getAppPath: () => '/app' },
    net: { fetch: vi.fn() },
    protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
}));

const APP_FRAME: SenderFrameCarrier = { senderFrame: { url: 'app://sourdaw/index.html' } };
const FOREIGN_FRAME: SenderFrameCarrier = { senderFrame: { url: 'https://evil.example/' } };
const isTrustedFrameUrl = (url: string | undefined): boolean => url === APP_FRAME.senderFrame?.url;

type Handler = (event: SenderFrameCarrier, ...args: readonly unknown[]) => unknown;

const collectingIpc = (): { ipcMain: IpcMainLike; handlers: Map<string, Handler> } => {
    const handlers = new Map<string, Handler>();
    return { ipcMain: { handle: (channel, listener) => handlers.set(channel, listener) }, handlers };
};

describe('registerScanCommand chunk offset and cancellation', () => {
    const registerHandlers = (
        overrides: Partial<ScanSupervisor> = {}
    ): Map<string, Handler> => {
        const { ipcMain, handlers } = collectingIpc();
        const supervisor: ScanSupervisor = {
            scan: vi.fn(async () => []),
            cancel: vi.fn(() => false),
            isRunning: () => false,
            dispose: () => undefined,
            ...overrides,
        };
        registerScanCommand({ ipcMain, isTrustedFrameUrl, supervisor });
        return handlers;
    };

    it('forwards a valid non-negative integer startOffset to the supervisor', async () => {
        const scan = vi.fn(async () => []);
        const handlers = registerHandlers({ scan });

        await handlers.get(commandChannel(SCAN_PLUGINS))?.(APP_FRAME, [['/CLAP'], false, 64]);

        expect(scan).toHaveBeenCalledWith({ paths: ['/CLAP'], startOffset: 64 });
    });

    it.each([-1, 1.5, '64', null, Number.NaN, 4_294_967_296])(
        'rejects invalid start_offset %j before invoking supervisor',
        async (startOffset) => {
            const scan = vi.fn(async () => []);
            const handlers = registerHandlers({ scan });

            await expect(
                handlers.get(commandChannel(SCAN_PLUGINS))?.(APP_FRAME, [['/CLAP'], false, startOffset])
            ).rejects.toThrow(/start_offset/u);
            expect(scan).not.toHaveBeenCalled();
        }
    );

    it('registers PLUGIN_SCAN_CANCEL_CHANNEL and delegates trusted calls to supervisor.cancel()', () => {
        const cancel = vi.fn(() => true);
        const handlers = registerHandlers({ cancel });
        const cancelHandler = handlers.get(PLUGIN_SCAN_CANCEL_CHANNEL);

        expect(cancelHandler).toBeDefined();
        expect(() => cancelHandler?.(FOREIGN_FRAME)).toThrow(/not the application/u);
        expect(cancelHandler?.(APP_FRAME)).toBe(true);
        expect(cancel).toHaveBeenCalledTimes(1);
    });
});
