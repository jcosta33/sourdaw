/** The desktop window's native full-screen state, pushed to its own renderer. */

import { WINDOW_FULL_SCREEN_CHANGED_CHANNEL } from './channels.js';

export type WindowFullScreenSource = {
    on(event: 'enter-full-screen', listener: () => void): unknown;
    on(event: 'leave-full-screen', listener: () => void): unknown;
    readonly webContents: {
        send(channel: string, fullScreen: boolean): void;
    };
};

/** Report the window entering and leaving native full screen. */
export function reportWindowFullScreen(window: WindowFullScreenSource): void {
    window.on('enter-full-screen', () => window.webContents.send(WINDOW_FULL_SCREEN_CHANGED_CHANNEL, true));
    window.on('leave-full-screen', () => window.webContents.send(WINDOW_FULL_SCREEN_CHANGED_CHANNEL, false));
}
