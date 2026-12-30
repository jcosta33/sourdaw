import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { isModalSurfaceOpen, subscribeToModalSurfaces, useModalSurface } from '../modalSurfaces';

const renderSurface = (open: boolean) =>
    renderHook((props: { open: boolean }) => useModalSurface(props.open), { initialProps: { open } });

describe('modal surfaces', () => {
    it('stays open until the last of several surfaces has closed or unmounted', () => {
        const first = renderSurface(true);
        const second = renderSurface(true);

        first.rerender({ open: false });
        expect(isModalSurfaceOpen()).toBe(true);

        second.unmount();
        expect(isModalSurfaceOpen()).toBe(false);
    });

    it('tells a subscriber of each opening and closing, until it unsubscribes', () => {
        const onChange = vi.fn();
        const unsubscribe = subscribeToModalSurfaces(onChange);
        const surface = renderSurface(false);
        expect(onChange).not.toHaveBeenCalled();

        surface.rerender({ open: true });
        surface.rerender({ open: false });
        expect(onChange).toHaveBeenCalledTimes(2);

        unsubscribe();
        surface.rerender({ open: true });
        expect(onChange).toHaveBeenCalledTimes(2);
        surface.unmount();
    });
});
