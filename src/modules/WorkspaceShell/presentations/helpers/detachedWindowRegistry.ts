const detachedWindows = new Set<Window>();

/** Register an open detached child window and return its unregister callback. */
export function registerDetachedWindow(win: Window): () => void {
    detachedWindows.add(win);
    return () => {
        detachedWindows.delete(win);
    };
}

/** Return the active element of whichever open application window currently has focus. */
export function getFocusedAppActiveElement(): Element | null {
    for (const win of detachedWindows) {
        if (win.closed) {
            detachedWindows.delete(win);
            continue;
        }
        if (win.document.hasFocus()) {
            return win.document.activeElement;
        }
    }
    return document.activeElement;
}
