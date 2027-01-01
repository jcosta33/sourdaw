const activeKeyboardGestures = new Set<() => void>();

/**
 * Registers an open keyboard slider gesture finalizer so programmatic undo/redo
 * (e.g. Electron menu `edit:undo` or toolbar Undo) can settle held keys before
 * snapshot comparison. Returns an idempotent unregister callback.
 */
export function registerActiveKeyboardGesture(finalize: () => void): () => void {
    activeKeyboardGestures.add(finalize);
    let removed = false;
    return () => {
        if (removed) {
            return;
        }
        removed = true;
        activeKeyboardGestures.delete(finalize);
    };
}

/** Synchronously finalizes all currently open keyboard slider gestures. */
export function flushActiveKeyboardGestures(): void {
    for (const finalize of [...activeKeyboardGestures]) {
        finalize();
    }
}
