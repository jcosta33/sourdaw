import { beginDragGesture, isPlainEscapePress } from '#/utils/UI/activeDragGesture';

/**
 * Marks a drag as live, so no other surface takes its Escape, and takes that press for the drag.
 * Returns the end of both, safe to call twice.
 */
export function watchDragEscape(cancel: () => void): () => void {
    const releaseMarker = beginDragGesture();

    function cancelOnEscape(event: KeyboardEvent): void {
        if (!isPlainEscapePress(event)) {
            return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        cancel();
    }

    window.addEventListener('keydown', cancelOnEscape, true);
    return () => {
        window.removeEventListener('keydown', cancelOnEscape, true);
        releaseMarker();
    };
}
