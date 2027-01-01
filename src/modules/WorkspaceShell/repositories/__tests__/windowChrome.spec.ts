import { describe, expect, it, vi } from 'vitest';

import { getWindowChromeControls } from '../windowChrome';

const controls = vi.hoisted(() => ({
    isFullScreen: vi.fn<() => Promise<boolean>>(),
    listenFullScreen: vi.fn<(callback: (fullScreen: boolean) => void) => () => void>(),
}));

vi.mock('#/utils/desktopBridge', () => ({
    desktopWindowControls: () => controls,
    usesFramelessWindowChrome: () => false,
    usesWindowControlsOverlayChrome: () => true,
}));

describe('getWindowChromeControls', () => {
    it("reads and follows the window's full-screen state through the desktop window controls", async () => {
        const unsubscribe = vi.fn<() => void>();
        const listener = vi.fn<(fullScreen: boolean) => void>();
        controls.isFullScreen.mockResolvedValue(true);
        controls.listenFullScreen.mockReturnValue(unsubscribe);

        const chrome = getWindowChromeControls();

        await expect(chrome.isFullScreen()).resolves.toBe(true);
        expect(chrome.listenFullScreen(listener)).toBe(unsubscribe);
        expect(controls.listenFullScreen).toHaveBeenCalledWith(listener);
    });
});
