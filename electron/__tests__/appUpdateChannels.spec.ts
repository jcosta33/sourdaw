import { describe, expect, it, vi } from 'vitest';

import { registerAppUpdateChannels } from '../appIpc.js';
import { createAppUpdateBridge } from '../appUpdateBridge.js';
import { type RendererIpc } from '../bridge.js';
import {
    APP_UPDATE_CHECK_CHANNEL,
    APP_UPDATE_OPEN_RELEASE_CHANNEL,
    type AppUpdateCheckResult,
} from '../channels.js';

import type { IpcMainLike, SenderFrameCarrier } from '../router.js';

const APP_FRAME: SenderFrameCarrier = { senderFrame: { url: 'app://sourdaw/index.html' } };
const FOREIGN_FRAME: SenderFrameCarrier = { senderFrame: { url: 'https://evil.example/' } };
const isTrustedFrameUrl = (url: string | undefined): boolean => url === APP_FRAME.senderFrame?.url;

type Handler = (event: SenderFrameCarrier, ...args: readonly unknown[]) => unknown;

const sampleUpdateResult = (): AppUpdateCheckResult => ({
    status: 'update-available',
    currentVersion: '0.1.0',
    latestVersion: '0.2.0',
    releaseUrl: 'https://github.com/jcosta33/sourdaw/releases/tag/v0.2.0',
    summaryLines: ['Improved rendering', 'Fixed MIDI export'],
    projectFormatNotice: 'Project format updated to schema 4.',
});

const setup = (checkResult: AppUpdateCheckResult = sampleUpdateResult()) => {
    const handlers = new Map<string, Handler>();
    const ipcMain: IpcMainLike = { handle: (channel, listener) => handlers.set(channel, listener) };
    const checkForUpdate = vi.fn(async () => checkResult);
    const openExternal = vi.fn(async () => undefined);

    registerAppUpdateChannels({
        ipcMain,
        isTrustedFrameUrl,
        checkForUpdate,
        openExternal,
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
        checkForUpdate,
        openExternal,
        bridge: createAppUpdateBridge(bridgeIpc),
    };
};

describe('appUpdateChannels and bridge', () => {
    it('rejects untrusted sender frames on check and openReleasePage', () => {
        const { handlers, checkForUpdate, openExternal } = setup();

        expect(() => handlers.get(APP_UPDATE_CHECK_CHANNEL)?.(FOREIGN_FRAME, { manual: true })).toThrow(
            /not the application/u
        );
        expect(() =>
            handlers.get(APP_UPDATE_OPEN_RELEASE_CHANNEL)?.(
                FOREIGN_FRAME,
                'https://github.com/jcosta33/sourdaw/releases/tag/v0.2.0'
            )
        ).toThrow(/not the application/u);
        expect(checkForUpdate).not.toHaveBeenCalled();
        expect(openExternal).not.toHaveBeenCalled();
    });

    it('forwards manual and automatic check options and returns validated update results', async () => {
        const { bridge, checkForUpdate } = setup();

        await expect(bridge.check()).resolves.toEqual(sampleUpdateResult());
        await expect(bridge.check({ manual: true })).resolves.toEqual(sampleUpdateResult());

        expect(checkForUpdate).toHaveBeenNthCalledWith(1, { manual: false });
        expect(checkForUpdate).toHaveBeenNthCalledWith(2, { manual: true });
    });

    it('opens official release URLs externally and refuses non-official URLs without calling openExternal', async () => {
        const { bridge, handlers, openExternal } = setup();
        const officialUrl = 'https://github.com/jcosta33/sourdaw/releases/tag/v0.2.0';

        await expect(bridge.openReleasePage(officialUrl)).resolves.toBe(true);
        expect(openExternal).toHaveBeenCalledWith(officialUrl);

        for (const badUrl of [
            'http://github.com/jcosta33/sourdaw/releases/tag/v0.2.0',
            'https://evil.example/jcosta33/sourdaw/releases/tag/v0.2.0',
            'javascript:alert(1)',
        ]) {
            await expect(bridge.openReleasePage(badUrl)).resolves.toBe(false);
            await expect(handlers.get(APP_UPDATE_OPEN_RELEASE_CHANNEL)?.(APP_FRAME, badUrl)).resolves.toBe(false);
        }
        expect(openExternal).toHaveBeenCalledTimes(1);
    });

    it('rejects malformed check options and malformed bridge payloads', async () => {
        const { handlers, bridge } = setup();
        expect(() => handlers.get(APP_UPDATE_CHECK_CHANNEL)?.(APP_FRAME, 'bad')).toThrow(TypeError);
        expect(() => handlers.get(APP_UPDATE_CHECK_CHANNEL)?.(APP_FRAME, { manual: 'yes' })).toThrow(TypeError);
        await expect(bridge.check('bad' as unknown as { manual?: boolean })).rejects.toThrow(TypeError);
        await expect(bridge.check({ manual: 'yes' as unknown as boolean })).rejects.toThrow(TypeError);

        const badPayloadBridge = createAppUpdateBridge({
            invoke: async () => ({
                status: 'update-available',
                currentVersion: '0.1.0',
                latestVersion: '0.2.0',
                releaseUrl: 'https://evil.example/release',
                summaryLines: [],
            }),
            on: vi.fn(),
        });
        await expect(badPayloadBridge.check()).rejects.toThrow(TypeError);
        await expect(
            badPayloadBridge.openReleasePage('https://github.com/jcosta33/sourdaw/releases/tag/v0.2.0')
        ).rejects.toThrow(TypeError);
    });
});
