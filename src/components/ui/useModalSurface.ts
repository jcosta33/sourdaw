import { useLayoutEffect } from 'react';

import { registerModalSurface } from '#/utils/UI/modalSurfaces';

/** Counts the calling component's surface as an open modal while `open` is true. */
export function useModalSurface(open: boolean): void {
    // Before the next paint, so that what has to make way for the surface is never drawn over it.
    useLayoutEffect(() => {
        if (!open) {
            return undefined;
        }
        return registerModalSurface();
    }, [open]);
}
