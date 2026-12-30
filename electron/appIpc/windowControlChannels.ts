import {
    WINDOW_CLOSE_CHANNEL,
    WINDOW_IS_HIDDEN_CHANNEL,
    WINDOW_IS_MAXIMIZED_CHANNEL,
    WINDOW_MINIMIZE_CHANNEL,
    WINDOW_TOGGLE_MAXIMIZE_CHANNEL,
} from '../channels.js';
import { withTrustedSenderEvent, type IpcMainLike } from '../router.js';
import { windowIsHidden, type WindowVisibilityTarget } from '../windowVisibility.js';

import type { TrustGuard } from './inputs.js';

/**
 * The slice of a `BrowserWindow` the frameless chrome drives, narrowed the same
 * way as `NativeDialogs`: the renderer may minimize, toggle the maximized
 * state, read that state, and close its own window — nothing else.
 */
export type WindowControlTarget = WindowVisibilityTarget & {
    readonly minimize: () => void;
    readonly maximize: () => void;
    readonly unmaximize: () => void;
    readonly isMaximized: () => boolean;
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

/**
 * The five window-control channels backing the frameless Linux chrome and the
 * window's hidden state.
 *
 * Each one resolves the calling window from the sender, so the controls in one
 * window can never drive another, and a sender with no window is a no-op
 * (reported as not-maximized, and hidden) rather than a throw into a dying
 * renderer.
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
};
