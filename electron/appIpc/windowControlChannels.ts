import type { Point } from 'electron';

import {
    WINDOW_CLOSE_CHANNEL,
    WINDOW_IS_FULL_SCREEN_CHANNEL,
    WINDOW_IS_HIDDEN_CHANNEL,
    WINDOW_IS_MAXIMIZED_CHANNEL,
    WINDOW_MINIMIZE_CHANNEL,
    WINDOW_TOGGLE_MAXIMIZE_CHANNEL,
    WINDOW_ZOOM_FACTOR_CHANNEL,
} from '../channels.js';
import { withTrustedSenderEvent, type IpcMainLike } from '../router.js';
import { getWindowButtonPosition } from '../windowChrome.js';
import { windowIsHidden, type WindowVisibilityTarget } from '../windowVisibility.js';

import type { TrustGuard } from './inputs.js';

/**
 * The slice of a `BrowserWindow` the window chrome drives, narrowed the same
 * way as `NativeDialogs`: the renderer may minimize, toggle the maximized
 * state, read that state and the full-screen state, place the native window
 * buttons for its zoom, and close its own window — nothing else.
 */
export type WindowControlTarget = WindowVisibilityTarget & {
    readonly minimize: () => void;
    readonly maximize: () => void;
    readonly unmaximize: () => void;
    readonly isMaximized: () => boolean;
    readonly isFullScreen: () => boolean;
    /** macOS only. */
    readonly setWindowButtonPosition?: (position: Point) => void;
    readonly close: () => void;
};

export type RegisterWindowControlChannelsInput = {
    readonly ipcMain: IpcMainLike;
    readonly isTrustedFrameUrl: TrustGuard;
    /**
     * Resolve the window a sender belongs to, or null when it has none — a
     * renderer that crashed between sending and being handled. Resolved per
     * call rather than captured, so crash-recovery window recreation never
     * leaves these channels pointing at a destroyed window.
     */
    readonly windowForSender: (sender: unknown) => WindowControlTarget | null;
};

/** The interface sizes the page can ask for; a factor outside them is refused. */
const MIN_ZOOM_FACTOR = 0.5;
const MAX_ZOOM_FACTOR = 2;

const isZoomFactor = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= MIN_ZOOM_FACTOR && value <= MAX_ZOOM_FACTOR;

/**
 * The window-control channels backing the frameless Linux chrome, the window's
 * hidden and full-screen states, and the place of the native window buttons.
 *
 * Each one resolves the calling window from the sender, so the controls in one
 * window can never drive another, and a sender with no window is a no-op
 * (reported as not-maximized, not full screen, and hidden) rather than a throw
 * into a dying renderer.
 */
export const registerWindowControlChannels = ({
    ipcMain,
    isTrustedFrameUrl,
    windowForSender,
}: RegisterWindowControlChannelsInput): void => {
    ipcMain.handle(
        WINDOW_MINIMIZE_CHANNEL,
        withTrustedSenderEvent('window.minimize', isTrustedFrameUrl, (event) => {
            windowForSender(event.sender)?.minimize();
        })
    );

    ipcMain.handle(
        WINDOW_TOGGLE_MAXIMIZE_CHANNEL,
        withTrustedSenderEvent('window.toggleMaximize', isTrustedFrameUrl, (event) => {
            const window = windowForSender(event.sender);
            if (window === null) {
                return false;
            }
            if (window.isMaximized()) {
                window.unmaximize();
            } else {
                window.maximize();
            }
            return window.isMaximized();
        })
    );

    ipcMain.handle(
        WINDOW_CLOSE_CHANNEL,
        withTrustedSenderEvent('window.close', isTrustedFrameUrl, (event) => {
            windowForSender(event.sender)?.close();
        })
    );

    ipcMain.handle(
        WINDOW_IS_MAXIMIZED_CHANNEL,
        withTrustedSenderEvent(
            'window.isMaximized',
            isTrustedFrameUrl,
            (event) => windowForSender(event.sender)?.isMaximized() ?? false
        )
    );

    ipcMain.handle(
        WINDOW_IS_HIDDEN_CHANNEL,
        withTrustedSenderEvent('window.isHidden', isTrustedFrameUrl, (event) => {
            const window = windowForSender(event.sender);
            return window === null || windowIsHidden(window);
        })
    );

    ipcMain.handle(
        WINDOW_IS_FULL_SCREEN_CHANNEL,
        withTrustedSenderEvent(
            'window.isFullScreen',
            isTrustedFrameUrl,
            (event) => windowForSender(event.sender)?.isFullScreen() ?? false
        )
    );

    ipcMain.handle(
        WINDOW_ZOOM_FACTOR_CHANNEL,
        withTrustedSenderEvent('window.setZoomFactor', isTrustedFrameUrl, (event, factor) => {
            if (!isZoomFactor(factor)) {
                throw new TypeError(
                    `window.setZoomFactor expects ${String(MIN_ZOOM_FACTOR)} to ${String(MAX_ZOOM_FACTOR)}`
                );
            }
            windowForSender(event.sender)?.setWindowButtonPosition?.(getWindowButtonPosition(factor));
        })
    );
};
