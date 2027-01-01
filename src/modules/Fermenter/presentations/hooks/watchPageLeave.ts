/**
 * Calls `leave` when the window loses focus or the page is hidden, after which a drag may never hear its pointer
 * let go. Returns the end of the watch.
 */
export function watchPageLeave(leave: () => void): () => void {
    function leaveWhenHidden(): void {
        if (document.visibilityState === 'hidden') {
            leave();
        }
    }

    window.addEventListener('blur', leave);
    document.addEventListener('visibilitychange', leaveWhenHidden);
    return () => {
        window.removeEventListener('blur', leave);
        document.removeEventListener('visibilitychange', leaveWhenHidden);
    };
}
