import { describe, expect, it, vi } from 'vitest';

import { WINDOW_FULL_SCREEN_CHANGED_CHANNEL } from '../channels.js';
import { reportWindowFullScreen } from '../windowFullScreen.js';

type FullScreenEvent = 'enter-full-screen' | 'leave-full-screen';

class FakeWindow {
    private readonly listeners = new Map<FullScreenEvent, (() => void)[]>();
    readonly webContents = { send: vi.fn<(channel: string, fullScreen: boolean) => void>() };

    on(event: FullScreenEvent, listener: () => void): this {
        const listeners = this.listeners.get(event) ?? [];
        this.listeners.set(event, [...listeners, listener]);
        return this;
    }

    emit(event: FullScreenEvent): void {
        for (const listener of this.listeners.get(event) ?? []) {
            listener();
        }
    }
}

describe('reportWindowFullScreen', () => {
    it.each([
        ['enter-full-screen', true],
        ['leave-full-screen', false],
    ] as const)('tells the renderer on %s that full screen is %s', (event, fullScreen) => {
        const window = new FakeWindow();
        reportWindowFullScreen(window);

        window.emit(event);

        expect(window.webContents.send.mock.calls).toEqual([[WINDOW_FULL_SCREEN_CHANGED_CHANNEL, fullScreen]]);
    });
});
