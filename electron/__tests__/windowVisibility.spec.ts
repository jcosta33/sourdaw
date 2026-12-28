import { describe, expect, it } from 'vitest';

import { reportWindowVisibility, windowIsHidden } from '../windowVisibility.js';

class FakeWindow {
    minimized = false;
    visible = true;
    private readonly listeners = new Map<string, (() => void)[]>();

    readonly isMinimized = (): boolean => this.minimized;
    readonly isVisible = (): boolean => this.visible;

    on(event: 'show' | 'hide' | 'minimize' | 'restore', listener: () => void): this {
        const listeners = this.listeners.get(event) ?? [];
        this.listeners.set(event, [...listeners, listener]);
        return this;
    }

    emit(event: 'show' | 'hide' | 'minimize' | 'restore'): void {
        for (const listener of this.listeners.get(event) ?? []) {
            listener();
        }
    }
}

describe('window visibility', () => {
    it('is hidden when the window is minimised or not visible', () => {
        const window = new FakeWindow();
        expect(windowIsHidden(window)).toBe(false);

        window.minimized = true;
        expect(windowIsHidden(window)).toBe(true);

        window.minimized = false;
        window.visible = false;
        expect(windowIsHidden(window)).toBe(true);
    });

    it('reports the hidden state on minimise, restore, hide and show', () => {
        const window = new FakeWindow();
        const reported: boolean[] = [];
        reportWindowVisibility(window, (hidden) => reported.push(hidden));

        window.minimized = true;
        window.emit('minimize');
        window.minimized = false;
        window.emit('restore');
        window.visible = false;
        window.emit('hide');
        window.visible = true;
        window.emit('show');

        expect(reported).toEqual([true, false, true, false]);
    });
});
