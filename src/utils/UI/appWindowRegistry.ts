const openDetachedWindows = new Set<Window>();

/** Register an open detached child window and return its unregister callback. */
export function registerDetachedAppWindow(win: Window): () => void {
    openDetachedWindows.add(win);
    return () => {
        openDetachedWindows.delete(win);
    };
}

/** Return the main document followed by all currently open detached child documents. */
export function getOpenAppDocuments(): Document[] {
    const documents: Document[] = [document];
    for (const win of openDetachedWindows) {
        if (win.closed) {
            openDetachedWindows.delete(win);
            continue;
        }
        documents.push(win.document);
    }
    return documents;
}

/** Return the active element of whichever open application window currently has focus. */
export function getFocusedAppActiveElement(): Element | null {
    for (const win of openDetachedWindows) {
        if (win.closed) {
            openDetachedWindows.delete(win);
            continue;
        }
        if (win.document.hasFocus()) {
            return win.document.activeElement;
        }
    }
    return document.activeElement;
}
