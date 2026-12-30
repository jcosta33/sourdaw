import { useLayoutEffect } from 'react';

// Modals that are not the shared dialog can sit anywhere in the tree, and watching the whole document for them
// would cost a callback on every change playback makes to it. So each one says when it is open.
const openSurfaces = new Set<symbol>();
const listeners = new Set<() => void>();

function announce(): void {
    for (const listener of listeners) {
        listener();
    }
}

function registerModalSurface(): () => void {
    const surface = Symbol('modal-surface');
    openSurfaces.add(surface);
    announce();
    return () => {
        openSurfaces.delete(surface);
        announce();
    };
}

export function subscribeToModalSurfaces(onChange: () => void): () => void {
    listeners.add(onChange);
    return () => {
        listeners.delete(onChange);
    };
}

export function isModalSurfaceOpen(): boolean {
    return openSurfaces.size > 0;
}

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
