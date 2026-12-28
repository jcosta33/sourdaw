/**
 * The one answer a display reads for whether anything it draws is on screen.
 *
 * A browser tab is hidden through the Page Visibility API. The desktop window
 * cannot use it: Sourdaw creates its window with `backgroundThrottling: false`
 * so animation frames keep running for the playhead feed and the live
 * automation writer, and Electron then keeps the page's visibility state
 * visible even while the window is minimised or hidden. The desktop shell
 * reports its own window's hidden state through `setDesktopWindowHidden`, so
 * the browser tab and the desktop window share the one answer below.
 *
 * This is for displays only. Playback, recording, transport and automation must
 * not read it: keeping `backgroundThrottling` disabled is exactly what lets
 * their work carry on while nothing is being drawn.
 */

let isDesktopWindowHidden = false;
const listeners = new Set<() => void>();

function isPageHidden(): boolean {
    return typeof document !== 'undefined' && document.hidden;
}

/** True when a paint would be unseen: the page or the desktop window is hidden. */
export function isWindowHidden(): boolean {
    return isPageHidden() || isDesktopWindowHidden;
}

/** Report the desktop shell's window hidden state; the browser never calls this. */
export function setDesktopWindowHidden(hidden: boolean): void {
    if (isDesktopWindowHidden === hidden) {
        return;
    }
    isDesktopWindowHidden = hidden;
    for (const listener of [...listeners]) {
        listener();
    }
}

/**
 * Follow any change of the shared answer, from the desktop window or the
 * browser tab. The listener reads `isWindowHidden()` for the current state.
 */
export function subscribeWindowHidden(listener: () => void): () => void {
    listeners.add(listener);
    document.addEventListener('visibilitychange', listener);
    return () => {
        listeners.delete(listener);
        document.removeEventListener('visibilitychange', listener);
    };
}
