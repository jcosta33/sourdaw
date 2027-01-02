import { describe, expect, it, vi } from 'vitest';

import { createDetachedPanelBoundsStore, type DisplayWorkArea } from '../detachedPanelBounds.js';
import { createDetachedPanelWindowManager, type DetachedChildWindowLike } from '../detachedPanelWindows.js';
import { attachWebContentsPolicy } from '../windowContentPolicy.js';

import type { BrowserWindow, BrowserWindowConstructorOptions, HandlerDetails } from 'electron';

vi.mock('electron', () => ({
    app: { isPackaged: false },
    shell: {
        openExternal: vi.fn(async () => undefined),
        openPath: vi.fn(async () => ''),
    },
}));

const PRIMARY_DISPLAY: DisplayWorkArea = {
    id: 1,
    workArea: { x: 0, y: 25, width: 1920, height: 1055 },
    scaleFactor: 1,
};

type WindowOpenHandler = Parameters<BrowserWindow['webContents']['setWindowOpenHandler']>[0];
type DidCreateWindowListener = (childWindow: DetachedChildWindowLike, details: { readonly frameName: string }) => void;

const createFakeMainWindow = () => {
    let windowOpenHandler: WindowOpenHandler | undefined;
    let didCreateWindowListener: DidCreateWindowListener | undefined;

    const fakeWindow = {
        webContents: {
            on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
                if (event === 'did-create-window') {
                    didCreateWindowListener = listener as DidCreateWindowListener;
                }
            }),
            setWindowOpenHandler: vi.fn((handler: WindowOpenHandler) => {
                windowOpenHandler = handler;
            }),
        },
    } as unknown as BrowserWindow;

    return {
        fakeWindow,
        triggerWindowOpen: (url: string, frameName: string) =>
            windowOpenHandler?.({ url, frameName } as HandlerDetails),
        triggerDidCreateWindow: (childWindow: DetachedChildWindowLike, frameName: string) => {
            didCreateWindowListener?.(childWindow, { frameName });
        },
    };
};

const createFakeChildWindow = (): DetachedChildWindowLike & { readonly destroySpy: ReturnType<typeof vi.fn> } => {
    let destroyed = false;
    const destroySpy = vi.fn(() => {
        destroyed = true;
    });
    return {
        isDestroyed: () => destroyed,
        isMinimized: () => false,
        restore: vi.fn(),
        show: vi.fn(),
        focus: vi.fn(),
        close: vi.fn(),
        destroy: destroySpy,
        getBounds: () => ({ x: 100, y: 100, width: 800, height: 400 }),
        setBounds: vi.fn(),
        setTitle: vi.fn(),
        on: vi.fn(),
        webContents: {
            on: vi.fn(),
            setWindowOpenHandler: vi.fn(),
        },
        destroySpy,
    };
};

describe('attachWebContentsPolicy detached panel handling', () => {
    it('allows about:blank with allowlisted detached panel frameName and supplies hardened options', () => {
        const detachedPanelWindows = createDetachedPanelWindowManager({
            getDisplays: () => [PRIMARY_DISPLAY],
            boundsStore: createDetachedPanelBoundsStore({ filePath: '' }),
        });
        const { fakeWindow, triggerWindowOpen } = createFakeMainWindow();

        attachWebContentsPolicy(fakeWindow, {
            isAllowedNavigation: () => true,
            isDevShell: false,
            probeExitMs: Number.NaN,
            detachedPanelWindows,
        });

        const result = triggerWindowOpen('about:blank', 'sourdaw-panel:mixer') as {
            readonly action: string;
            readonly overrideBrowserWindowOptions?: BrowserWindowConstructorOptions;
        };

        expect(result.action).toBe('allow');
        expect(result.overrideBrowserWindowOptions).toEqual(detachedPanelWindows.getWindowOpenOptions('mixer'));
    });

    it('denies about:blank with unknown frameName and non-about:blank with valid panel frameName', () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const detachedPanelWindows = createDetachedPanelWindowManager({
            getDisplays: () => [PRIMARY_DISPLAY],
            boundsStore: createDetachedPanelBoundsStore({ filePath: '' }),
        });
        const { fakeWindow, triggerWindowOpen } = createFakeMainWindow();

        attachWebContentsPolicy(fakeWindow, {
            isAllowedNavigation: () => true,
            isDevShell: false,
            probeExitMs: Number.NaN,
            detachedPanelWindows,
        });

        expect(triggerWindowOpen('about:blank', 'other')).toEqual({ action: 'deny' });
        expect(triggerWindowOpen('https://evil.example/', 'sourdaw-panel:mixer')).toEqual({ action: 'deny' });
        expect(triggerWindowOpen('app://sourdaw/index.html', 'sourdaw-panel:mixer')).toEqual({ action: 'deny' });
        warnSpy.mockRestore();
    });

    it('registers allowlisted child windows and destroys unexpected ones on did-create-window', () => {
        const detachedPanelWindows = createDetachedPanelWindowManager({
            getDisplays: () => [PRIMARY_DISPLAY],
            boundsStore: createDetachedPanelBoundsStore({ filePath: '' }),
        });
        const registerSpy = vi.spyOn(detachedPanelWindows, 'registerChildWindow');
        const { fakeWindow, triggerDidCreateWindow } = createFakeMainWindow();

        attachWebContentsPolicy(fakeWindow, {
            isAllowedNavigation: () => true,
            isDevShell: false,
            probeExitMs: Number.NaN,
            detachedPanelWindows,
        });

        const validChild = createFakeChildWindow();
        triggerDidCreateWindow(validChild, 'sourdaw-panel:mixer');
        expect(registerSpy).toHaveBeenCalledWith('mixer', validChild);
        expect(validChild.destroySpy).not.toHaveBeenCalled();

        const unexpectedChild = createFakeChildWindow();
        triggerDidCreateWindow(unexpectedChild, 'unexpected-frame');
        expect(registerSpy).toHaveBeenCalledTimes(1);
        expect(unexpectedChild.destroySpy).toHaveBeenCalledOnce();
    });
});
