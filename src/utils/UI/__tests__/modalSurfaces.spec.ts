import { describe, expect, it, vi } from 'vitest';

import { isModalSurfaceOpen, registerModalSurface, subscribeToModalSurfaces } from '../modalSurfaces';

describe('modal surfaces', () => {
    it('stays open until the last of several surfaces has been released', () => {
        const releaseFirst = registerModalSurface();
        const releaseSecond = registerModalSurface();

        releaseFirst();
        expect(isModalSurfaceOpen()).toBe(true);

        releaseSecond();
        expect(isModalSurfaceOpen()).toBe(false);
    });

    it('tells a subscriber of each opening and closing, until it unsubscribes', () => {
        const onChange = vi.fn();
        const unsubscribe = subscribeToModalSurfaces(onChange);

        const release = registerModalSurface();
        release();
        expect(onChange).toHaveBeenCalledTimes(2);

        unsubscribe();
        registerModalSurface()();
        expect(onChange).toHaveBeenCalledTimes(2);
    });
});
