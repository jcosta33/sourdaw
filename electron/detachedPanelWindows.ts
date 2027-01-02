import {
    clampBoundsToVisibleDisplays,
    computeDisplayTopologyKey,
    DETACHED_PANEL_DEFAULTS,
    resolveInitialDetachedBounds,
    type DetachedPanelBoundsStore,
    type DetachedPanelId,
    type DisplayWorkArea,
    type WindowBounds,
} from './detachedPanelBounds.js';
import { systemTimers, type TimerHandle, type Timers } from './timers.js';

import type { BrowserWindowConstructorOptions } from 'electron';

const DEFAULT_PERSIST_DEBOUNCE_MS = 150;

export type DetachedChildWindowWebContentsLike = {
    readonly on: (
        event: 'will-navigate',
        listener: (event: { preventDefault: () => void }, url: string) => void
    ) => unknown;
    readonly setWindowOpenHandler: (handler: (details: { readonly url: string }) => { readonly action: 'deny' }) => void;
};

export type DetachedChildWindowLike = {
    readonly isDestroyed: () => boolean;
    readonly isMinimized: () => boolean;
    readonly restore: () => void;
    readonly show: () => void;
    readonly focus: () => void;
    readonly close: () => void;
    readonly destroy: () => void;
    readonly getBounds: () => WindowBounds;
    readonly setBounds: (bounds: WindowBounds) => void;
    readonly setTitle: (title: string) => void;
    on(event: 'move', listener: () => void): unknown;
    on(event: 'resize', listener: () => void): unknown;
    on(event: 'close', listener: () => void): unknown;
    on(event: 'closed', listener: () => void): unknown;
    readonly webContents: DetachedChildWindowWebContentsLike;
};

export type DetachedPanelWindowManagerDeps = {
    readonly getDisplays: () => readonly DisplayWorkArea[];
    readonly boundsStore: DetachedPanelBoundsStore;
    readonly timers?: Timers;
    readonly persistDebounceMs?: number;
};

export type DetachedPanelWindowManager = {
    readonly getWindowOpenOptions: (panelId: DetachedPanelId) => BrowserWindowConstructorOptions;
    readonly registerChildWindow: (panelId: DetachedPanelId, childWindow: DetachedChildWindowLike) => void;
    readonly focus: (panelId: DetachedPanelId) => boolean;
    readonly close: (panelId: DetachedPanelId) => boolean;
    readonly setTitle: (panelId: DetachedPanelId, title: string) => boolean;
    readonly closeAll: () => void;
    readonly reclampAllToVisibleDisplays: () => void;
    readonly isDetachedWindow: (candidate: unknown) => boolean;
    readonly getDetachedWebContents: (candidate: unknown) => DetachedChildWindowWebContentsLike | undefined;
};

export const createDetachedPanelWindowManager = ({
    getDisplays,
    boundsStore,
    timers = systemTimers,
    persistDebounceMs = DEFAULT_PERSIST_DEBOUNCE_MS,
}: DetachedPanelWindowManagerDeps): DetachedPanelWindowManager => {
    const openWindows = new Map<DetachedPanelId, DetachedChildWindowLike>();
    const pendingTimers = new Map<DetachedChildWindowLike, TimerHandle>();

    const cancelPendingTimer = (childWindow: DetachedChildWindowLike): void => {
        const timer = pendingTimers.get(childWindow);
        if (timer !== undefined) {
            timer.cancel();
            pendingTimers.delete(childWindow);
        }
    };

    const persistWindowBounds = (panelId: DetachedPanelId, childWindow: DetachedChildWindowLike): void => {
        if (childWindow.isDestroyed()) {
            return;
        }
        const displays = getDisplays();
        const topologyKey = computeDisplayTopologyKey(displays);
        boundsStore.record(topologyKey, panelId, childWindow.getBounds());
    };

    return {
        getWindowOpenOptions: (panelId) => {
            const defaults = DETACHED_PANEL_DEFAULTS[panelId];
            const bounds = resolveInitialDetachedBounds(panelId, boundsStore.getAll(), getDisplays());
            return {
                x: bounds.x,
                y: bounds.y,
                width: bounds.width,
                height: bounds.height,
                minWidth: defaults.minWidth,
                minHeight: defaults.minHeight,
                title: defaults.title,
                backgroundColor: '#0a0a0a',
                autoHideMenuBar: true,
                webPreferences: {
                    sandbox: true,
                    contextIsolation: true,
                    nodeIntegration: false,
                    backgroundThrottling: false,
                },
            };
        },

        registerChildWindow: (panelId, childWindow) => {
            openWindows.set(panelId, childWindow);

            childWindow.webContents.on('will-navigate', (event) => {
                event.preventDefault();
            });
            childWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

            const schedulePersist = (): void => {
                cancelPendingTimer(childWindow);
                const handle = timers.setTimer(() => {
                    pendingTimers.delete(childWindow);
                    persistWindowBounds(panelId, childWindow);
                }, persistDebounceMs);
                pendingTimers.set(childWindow, handle);
            };

            const flushPersist = (): void => {
                cancelPendingTimer(childWindow);
                persistWindowBounds(panelId, childWindow);
            };

            childWindow.on('move', schedulePersist);
            childWindow.on('resize', schedulePersist);
            childWindow.on('close', flushPersist);
            childWindow.on('closed', () => {
                cancelPendingTimer(childWindow);
                if (openWindows.get(panelId) === childWindow) {
                    openWindows.delete(panelId);
                }
            });
        },

        focus: (panelId) => {
            const win = openWindows.get(panelId);
            if (win === undefined || win.isDestroyed()) {
                return false;
            }
            if (win.isMinimized()) {
                win.restore();
            }
            win.show();
            win.focus();
            return true;
        },

        close: (panelId) => {
            const win = openWindows.get(panelId);
            if (win === undefined || win.isDestroyed()) {
                return false;
            }
            win.close();
            return true;
        },

        setTitle: (panelId, title) => {
            const win = openWindows.get(panelId);
            if (win === undefined || win.isDestroyed()) {
                return false;
            }
            win.setTitle(title);
            return true;
        },

        closeAll: () => {
            const windows = [...openWindows.values()];
            openWindows.clear();
            for (const win of windows) {
                cancelPendingTimer(win);
                if (!win.isDestroyed()) {
                    win.close();
                }
            }
        },

        reclampAllToVisibleDisplays: () => {
            const displays = getDisplays();
            for (const [panelId, win] of openWindows) {
                if (win.isDestroyed()) {
                    continue;
                }
                const defaults = DETACHED_PANEL_DEFAULTS[panelId];
                const current = win.getBounds();
                const clamped = clampBoundsToVisibleDisplays(current, displays, {
                    width: defaults.minWidth,
                    height: defaults.minHeight,
                });
                if (
                    clamped.x !== current.x ||
                    clamped.y !== current.y ||
                    clamped.width !== current.width ||
                    clamped.height !== current.height
                ) {
                    win.setBounds(clamped);
                }
            }
        },

        isDetachedWindow: (candidate) => {
            if (candidate === undefined || candidate === null) {
                return false;
            }
            for (const win of openWindows.values()) {
                if (win === candidate && !win.isDestroyed()) {
                    return true;
                }
            }
            return false;
        },

        getDetachedWebContents: (candidate) => {
            if (candidate === undefined || candidate === null) {
                return undefined;
            }
            for (const win of openWindows.values()) {
                if (win === candidate && !win.isDestroyed()) {
                    return win.webContents;
                }
            }
            return undefined;
        },
    };
};
