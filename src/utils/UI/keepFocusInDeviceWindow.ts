/**
 * A ref for a part of the panel that a change made elsewhere, by undo or a collaborator, can take away. Removed
 * while it holds the focus, it hands the focus to the device window, from which keyboard undo and Tab still start;
 * from the page they do not. React runs the cleanup before it takes the node out.
 *
 * Pass the function itself: a new function on each render would run the cleanup while the part stays.
 */
export function keepFocusInDeviceWindow(part: HTMLElement | null): (() => void) | undefined {
    if (part === null) {
        return undefined;
    }

    return () => {
        if (part.contains(document.activeElement)) {
            part.closest<HTMLElement>('[data-device-editor]')?.focus({ preventScroll: true });
        }
    };
}
