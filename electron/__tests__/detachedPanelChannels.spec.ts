import { describe, expect, it, vi } from 'vitest';

import { registerDetachedPanelChannels, type DetachedPanelWindowCommandTarget } from '../appIpc.js';
import { type RendererIpc } from '../bridge.js';
import {
    DETACHED_PANEL_CLOSE_CHANNEL,
    DETACHED_PANEL_FOCUS_CHANNEL,
    DETACHED_PANEL_SET_TITLE_CHANNEL,
} from '../channels.js';
import { DETACHED_PANEL_TITLE_MAX_LENGTH } from '../detachedPanelIds.js';
import { createDetachedPanelsBridge } from '../detachedPanelsBridge.js';

import type { IpcMainLike, SenderFrameCarrier } from '../router.js';

const APP_FRAME: SenderFrameCarrier = { senderFrame: { url: 'app://sourdaw/index.html' } };
const FOREIGN_FRAME: SenderFrameCarrier = { senderFrame: { url: 'https://evil.example/' } };
const isTrustedFrameUrl = (url: string | undefined): boolean => url === APP_FRAME.senderFrame?.url;

type Handler = (event: SenderFrameCarrier, ...args: readonly unknown[]) => unknown;

const setup = () => {
    const handlers = new Map<string, Handler>();
    const ipcMain: IpcMainLike = { handle: (channel, listener) => handlers.set(channel, listener) };
    const detachedPanelWindows: DetachedPanelWindowCommandTarget = {
        focus: vi.fn(() => true),
        close: vi.fn(() => true),
        setTitle: vi.fn(() => true),
    };

    registerDetachedPanelChannels({
        ipcMain,
        isTrustedFrameUrl,
        detachedPanelWindows,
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
        detachedPanelWindows,
        bridge: createDetachedPanelsBridge(bridgeIpc),
    };
};

describe('detachedPanelChannels and bridge', () => {
    it('rejects untrusted sender frames on all detached panel channels', () => {
        const { handlers, detachedPanelWindows } = setup();

        expect(() => handlers.get(DETACHED_PANEL_FOCUS_CHANNEL)?.(FOREIGN_FRAME, 'mixer')).toThrow(
            /not the application/u
        );
        expect(() => handlers.get(DETACHED_PANEL_CLOSE_CHANNEL)?.(FOREIGN_FRAME, 'editor')).toThrow(
            /not the application/u
        );
        expect(() =>
            handlers.get(DETACHED_PANEL_SET_TITLE_CHANNEL)?.(FOREIGN_FRAME, 'device', 'Sourdaw — Device')
        ).toThrow(/not the application/u);

        expect(detachedPanelWindows.focus).not.toHaveBeenCalled();
        expect(detachedPanelWindows.close).not.toHaveBeenCalled();
        expect(detachedPanelWindows.setTitle).not.toHaveBeenCalled();
    });

    it('invokes manager methods for valid panelIds and titles', async () => {
        const { bridge, detachedPanelWindows } = setup();

        await expect(bridge.focus('mixer')).resolves.toBe(true);
        await expect(bridge.close('editor')).resolves.toBe(true);
        await expect(bridge.setTitle('device', 'Levain — Track 1')).resolves.toBe(true);

        expect(detachedPanelWindows.focus).toHaveBeenCalledWith('mixer');
        expect(detachedPanelWindows.close).toHaveBeenCalledWith('editor');
        expect(detachedPanelWindows.setTitle).toHaveBeenCalledWith('device', 'Levain — Track 1');
    });

    it('rejects invalid panelIds and invalid titles in both channels and bridge', async () => {
        const { handlers, bridge, detachedPanelWindows } = setup();

        for (const badId of ['unknown', '', 123, null, 'MIXER']) {
            expect(() => handlers.get(DETACHED_PANEL_FOCUS_CHANNEL)?.(APP_FRAME, badId)).toThrow(TypeError);
            expect(() => handlers.get(DETACHED_PANEL_CLOSE_CHANNEL)?.(APP_FRAME, badId)).toThrow(TypeError);
            expect(() => handlers.get(DETACHED_PANEL_SET_TITLE_CHANNEL)?.(APP_FRAME, badId, 'Valid')).toThrow(
                TypeError
            );
            await expect(bridge.focus(badId as 'mixer')).rejects.toThrow(TypeError);
            await expect(bridge.close(badId as 'mixer')).rejects.toThrow(TypeError);
            await expect(bridge.setTitle(badId as 'mixer', 'Valid')).rejects.toThrow(TypeError);
        }

        const oversizedTitle = 'a'.repeat(DETACHED_PANEL_TITLE_MAX_LENGTH + 1);
        for (const badTitle of ['', '   ', oversizedTitle, 42, null, undefined]) {
            expect(() => handlers.get(DETACHED_PANEL_SET_TITLE_CHANNEL)?.(APP_FRAME, 'mixer', badTitle)).toThrow(
                TypeError
            );
            await expect(bridge.setTitle('mixer', badTitle as string)).rejects.toThrow(TypeError);
        }

        expect(detachedPanelWindows.focus).not.toHaveBeenCalled();
        expect(detachedPanelWindows.close).not.toHaveBeenCalled();
        expect(detachedPanelWindows.setTitle).not.toHaveBeenCalled();
    });

    it('rejects non-boolean IPC responses in createDetachedPanelsBridge', async () => {
        for (const badAnswer of ['true', 1, null, undefined, {}]) {
            const badBridge = createDetachedPanelsBridge({
                invoke: async () => badAnswer,
                on: vi.fn(),
            });

            await expect(badBridge.focus('mixer')).rejects.toThrow(TypeError);
            await expect(badBridge.close('editor')).rejects.toThrow(TypeError);
            await expect(badBridge.setTitle('device', 'Device')).rejects.toThrow(TypeError);
        }
    });
});
