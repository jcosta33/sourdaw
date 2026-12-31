import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { isModalSurfaceOpen } from '#/utils/UI/modalSurfaces';

import { useModalSurface } from '../useModalSurface';

const renderSurface = (open: boolean) =>
    renderHook((props: { open: boolean }) => useModalSurface(props.open), { initialProps: { open } });

describe('useModalSurface', () => {
    it('counts the surface as open only while asked to', () => {
        const surface = renderSurface(false);
        expect(isModalSurfaceOpen()).toBe(false);

        surface.rerender({ open: true });
        expect(isModalSurfaceOpen()).toBe(true);

        surface.rerender({ open: false });
        expect(isModalSurfaceOpen()).toBe(false);
    });

    it('releases the surface when its component unmounts', () => {
        const surface = renderSurface(true);

        surface.unmount();

        expect(isModalSurfaceOpen()).toBe(false);
    });
});
