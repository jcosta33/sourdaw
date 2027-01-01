import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    isWindowHidden,
    markDesktopWindowVisibilityPending,
    setDesktopWindowHidden,
    subscribeWindowHidden,
} from '../windowVisibility';

describe('window visibility', () => {
    afterEach(() => {
        setDesktopWindowHidden(false);
        vi.restoreAllMocks();
    });

    it('answers visible for a visible browser tab with no desktop report', () => {
        expect(isWindowHidden()).toBe(false);
    });

    it('answers hidden while the browser tab is hidden', () => {
        vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);

        expect(isWindowHidden()).toBe(true);
    });

    it('answers hidden while the desktop window is hidden even when the page stays visible', () => {
        setDesktopWindowHidden(true);

        expect(isWindowHidden()).toBe(true);

        setDesktopWindowHidden(false);

        expect(isWindowHidden()).toBe(false);
    });

    it('holds the desktop gate closed until the first answer arrives', () => {
        const changed = vi.fn();
        const unsubscribe = subscribeWindowHidden(changed);

        markDesktopWindowVisibilityPending();
        expect(isWindowHidden()).toBe(true);
        expect(changed).toHaveBeenCalledTimes(1);

        markDesktopWindowVisibilityPending();
        setDesktopWindowHidden(true);
        expect(changed).toHaveBeenCalledTimes(1);

        setDesktopWindowHidden(false);
        expect(isWindowHidden()).toBe(false);
        expect(changed).toHaveBeenCalledTimes(2);

        unsubscribe();
    });

    it('tells subscribers once on a change, for either the desktop window or the browser tab', () => {
        const changed = vi.fn();
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        const unsubscribe = subscribeWindowHidden(changed);

        setDesktopWindowHidden(true);
        expect(changed).toHaveBeenCalledTimes(1);
        setDesktopWindowHidden(true);
        expect(changed).toHaveBeenCalledTimes(1);
        document.dispatchEvent(new Event('visibilitychange'));
        expect(changed).toHaveBeenCalledTimes(2);

        hidden.mockReturnValue(false);
        document.dispatchEvent(new Event('visibilitychange'));
        expect(changed).toHaveBeenCalledTimes(3);

        unsubscribe();
        setDesktopWindowHidden(false);
        document.dispatchEvent(new Event('visibilitychange'));
        expect(changed).toHaveBeenCalledTimes(3);
    });
});
