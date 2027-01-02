import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { registerSafeStartChannels } from '../appIpc.js';
import { type RendererIpc } from '../bridge.js';
import {
    SAFE_START_BEGIN_PLUGIN_LOAD_CHANNEL,
    SAFE_START_BEGIN_PROJECT_OPEN_CHANNEL,
    SAFE_START_DISMISS_CHANNEL,
    SAFE_START_END_PLUGIN_LOAD_CHANNEL,
    SAFE_START_END_PROJECT_OPEN_CHANNEL,
    SAFE_START_GET_LAUNCH_STATE_CHANNEL,
} from '../channels.js';
import { createSafeStartBridge } from '../safeStartBridge.js';
import { createSafeStartMarkerStore, type SafeStartMarkerStore } from '../safeStartMarker.js';

import type { IpcMainLike, SenderFrameCarrier } from '../router.js';

const APP_FRAME: SenderFrameCarrier = { senderFrame: { url: 'app://sourdaw/index.html' } };
const FOREIGN_FRAME: SenderFrameCarrier = { senderFrame: { url: 'https://evil.example/' } };
const isTrustedFrameUrl = (url: string | undefined): boolean => url === APP_FRAME.senderFrame?.url;

type Handler = (event: SenderFrameCarrier, ...args: readonly unknown[]) => unknown;

const collectingIpc = (): {
    ipcMain: IpcMainLike;
    handlers: Map<string, Handler>;
    bridgeIpc: RendererIpc;
} => {
    const handlers = new Map<string, Handler>();
    return {
        ipcMain: { handle: (channel, listener) => handlers.set(channel, listener) },
        handlers,
        bridgeIpc: {
            invoke: async (channel, ...args) => {
                const handler = handlers.get(channel);
                if (handler === undefined) {
                    throw new Error(`No handler registered for ${channel}`);
                }
                return handler(APP_FRAME, ...args);
            },
            on: vi.fn(),
        },
    };
};

const createStoreSpy = (): SafeStartMarkerStore => ({
    getLaunchState: vi.fn(() => ({ crashMarker: null, requestedByLaunch: false })),
    noteLaunchSafeStartRequested: vi.fn(),
    dismissLaunchState: vi.fn(),
    beginProjectOpen: vi.fn(),
    endProjectOpen: vi.fn(),
    beginPluginLoad: vi.fn(),
    endPluginLoad: vi.fn(),
    promoteActiveMarkerOnRendererCrash: vi.fn(),
});

const tempDirs: string[] = [];

describe('safeStartChannels', () => {
    afterEach(() => {
        for (const dir of tempDirs.splice(0)) {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('rejects untrusted sender frames on every safe-start channel', () => {
        const { ipcMain, handlers } = collectingIpc();
        const store = createStoreSpy();
        registerSafeStartChannels({ ipcMain, isTrustedFrameUrl, store });

        const channels = [
            SAFE_START_GET_LAUNCH_STATE_CHANNEL,
            SAFE_START_DISMISS_CHANNEL,
            SAFE_START_BEGIN_PROJECT_OPEN_CHANNEL,
            SAFE_START_END_PROJECT_OPEN_CHANNEL,
            SAFE_START_BEGIN_PLUGIN_LOAD_CHANNEL,
            SAFE_START_END_PLUGIN_LOAD_CHANNEL,
        ];

        for (const channel of channels) {
            expect(() => handlers.get(channel)?.(FOREIGN_FRAME)).toThrow(/not the application/u);
        }
        expect(store.getLaunchState).not.toHaveBeenCalled();
        expect(store.dismissLaunchState).not.toHaveBeenCalled();
        expect(store.beginProjectOpen).not.toHaveBeenCalled();
        expect(store.endProjectOpen).not.toHaveBeenCalled();
        expect(store.beginPluginLoad).not.toHaveBeenCalled();
        expect(store.endPluginLoad).not.toHaveBeenCalled();
    });

    it('forwards validated payloads to the marker store', async () => {
        const { ipcMain, handlers } = collectingIpc();
        const store = createStoreSpy();
        registerSafeStartChannels({ ipcMain, isTrustedFrameUrl, store });

        await handlers.get(SAFE_START_GET_LAUNCH_STATE_CHANNEL)?.(APP_FRAME);
        await handlers.get(SAFE_START_DISMISS_CHANNEL)?.(APP_FRAME);
        await handlers.get(SAFE_START_BEGIN_PROJECT_OPEN_CHANNEL)?.(APP_FRAME, {
            projectId: 'proj-1',
            projectName: 'Track One',
        });
        await handlers.get(SAFE_START_BEGIN_PROJECT_OPEN_CHANNEL)?.(APP_FRAME, undefined);
        await handlers.get(SAFE_START_END_PROJECT_OPEN_CHANNEL)?.(APP_FRAME);
        await handlers.get(SAFE_START_BEGIN_PLUGIN_LOAD_CHANNEL)?.(APP_FRAME, {
            instanceId: 'inst-1',
            pluginId: 'com.acme.eq',
            pluginName: 'Acme EQ',
        });
        await handlers.get(SAFE_START_END_PLUGIN_LOAD_CHANNEL)?.(APP_FRAME, 'inst-1');

        expect(store.getLaunchState).toHaveBeenCalledTimes(1);
        expect(store.dismissLaunchState).toHaveBeenCalledTimes(1);
        expect(store.beginProjectOpen).toHaveBeenNthCalledWith(1, {
            projectId: 'proj-1',
            projectName: 'Track One',
        });
        expect(store.beginProjectOpen).toHaveBeenNthCalledWith(2, undefined);
        expect(store.endProjectOpen).toHaveBeenCalledTimes(1);
        expect(store.beginPluginLoad).toHaveBeenCalledWith({
            instanceId: 'inst-1',
            pluginId: 'com.acme.eq',
            pluginName: 'Acme EQ',
        });
        expect(store.endPluginLoad).toHaveBeenCalledWith('inst-1');
    });

    it('rejects malformed payloads with TypeError before touching the marker store', () => {
        const { ipcMain, handlers } = collectingIpc();
        const store = createStoreSpy();
        registerSafeStartChannels({ ipcMain, isTrustedFrameUrl, store });

        const oversized = 'x'.repeat(513);

        const beginProjectOpen = handlers.get(SAFE_START_BEGIN_PROJECT_OPEN_CHANNEL);
        expect(() => beginProjectOpen?.(APP_FRAME, null)).toThrow(TypeError);
        expect(() => beginProjectOpen?.(APP_FRAME, ['proj-1'])).toThrow(TypeError);
        expect(() => beginProjectOpen?.(APP_FRAME, { projectId: '' })).toThrow(TypeError);
        expect(() => beginProjectOpen?.(APP_FRAME, { projectId: '   ' })).toThrow(TypeError);
        expect(() => beginProjectOpen?.(APP_FRAME, { projectName: oversized })).toThrow(TypeError);
        expect(() => beginProjectOpen?.(APP_FRAME, { extra: 'bad' })).toThrow(TypeError);
        expect(() => beginProjectOpen?.(APP_FRAME, JSON.parse('{"__proto__":{"projectId":"x"}}'))).toThrow(TypeError);
        expect(() => beginProjectOpen?.(APP_FRAME, new Date())).toThrow(TypeError);

        const beginPluginLoad = handlers.get(SAFE_START_BEGIN_PLUGIN_LOAD_CHANNEL);
        expect(() => beginPluginLoad?.(APP_FRAME, undefined)).toThrow(TypeError);
        expect(() =>
            beginPluginLoad?.(APP_FRAME, JSON.parse('{"__proto__":{"instanceId":"i"}}'))
        ).toThrow(TypeError);
        expect(() => beginPluginLoad?.(APP_FRAME, new Date())).toThrow(TypeError);
        expect(() =>
            beginPluginLoad?.(APP_FRAME, { instanceId: 'i', pluginId: 'p', pluginName: '' })
        ).toThrow(TypeError);
        expect(() =>
            beginPluginLoad?.(APP_FRAME, { instanceId: 'i', pluginId: 42, pluginName: 'n' })
        ).toThrow(TypeError);
        expect(() =>
            beginPluginLoad?.(APP_FRAME, { instanceId: oversized, pluginId: 'p', pluginName: 'n' })
        ).toThrow(TypeError);
        expect(() =>
            beginPluginLoad?.(APP_FRAME, { instanceId: 'i', pluginId: 'p', pluginName: 'n', extra: 1 })
        ).toThrow(TypeError);

        const endPluginLoad = handlers.get(SAFE_START_END_PLUGIN_LOAD_CHANNEL);
        expect(() => endPluginLoad?.(APP_FRAME, undefined)).toThrow(TypeError);
        expect(() => endPluginLoad?.(APP_FRAME, '')).toThrow(TypeError);
        expect(() => endPluginLoad?.(APP_FRAME, 123)).toThrow(TypeError);
        expect(() => endPluginLoad?.(APP_FRAME, oversized)).toThrow(TypeError);

        expect(store.beginProjectOpen).not.toHaveBeenCalled();
        expect(store.beginPluginLoad).not.toHaveBeenCalled();
        expect(store.endPluginLoad).not.toHaveBeenCalled();
    });

    it('round-trips through createSafeStartBridge and a real marker store', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'sourdaw-safe-start-ipc-'));
        tempDirs.push(dir);
        const markerPath = join(dir, 'safe-start-marker.json');

        let tick = 1_700_000_000_000;
        const now = (): number => {
            tick += 50;
            return tick;
        };

        const store = createSafeStartMarkerStore({ markerPath, requestedByLaunch: true, now });
        const { ipcMain, bridgeIpc } = collectingIpc();
        registerSafeStartChannels({ ipcMain, isTrustedFrameUrl, store });
        const bridge = createSafeStartBridge(bridgeIpc);

        await expect(bridge.getLaunchState()).resolves.toEqual({
            crashMarker: null,
            requestedByLaunch: true,
        });

        await bridge.dismiss();
        await expect(bridge.getLaunchState()).resolves.toEqual({
            crashMarker: null,
            requestedByLaunch: false,
        });

        await bridge.beginProjectOpen({ projectId: 'proj-rt', projectName: 'Roundtrip' });
        await bridge.beginPluginLoad({
            instanceId: 'inst-rt',
            pluginId: 'com.rt.plug',
            pluginName: 'RT Plug',
        });

        const nextLaunch = createSafeStartMarkerStore({ markerPath, now });
        const nextIpc = collectingIpc();
        registerSafeStartChannels({ ipcMain: nextIpc.ipcMain, isTrustedFrameUrl, store: nextLaunch });
        const nextBridge = createSafeStartBridge(nextIpc.bridgeIpc);

        await expect(nextBridge.getLaunchState()).resolves.toEqual({
            crashMarker: {
                version: 1,
                startedAtMs: 1_700_000_000_050,
                projectOpen: true,
                projectId: 'proj-rt',
                projectName: 'Roundtrip',
                loadingPlugins: [{ instanceId: 'inst-rt', pluginId: 'com.rt.plug', pluginName: 'RT Plug' }],
            },
            requestedByLaunch: false,
        });

        await bridge.endPluginLoad('inst-rt');
        await bridge.endProjectOpen();

        const cleanLaunch = createSafeStartMarkerStore({ markerPath, now });
        expect(cleanLaunch.getLaunchState()).toEqual({
            crashMarker: null,
            requestedByLaunch: false,
        });
    });

    it('rejects unsupported getLaunchState payloads returned across the bridge', async () => {
        const badBridge = createSafeStartBridge({
            invoke: async () => ({ crashMarker: { version: 2 }, requestedByLaunch: false }),
            on: vi.fn(),
        });

        await expect(badBridge.getLaunchState()).rejects.toThrow(TypeError);
    });
});
