/**
 * Asks the enclosing track menu to open against `anchor`, at its lower left corner, for a press that
 * carries no pointer position of its own.
 */
export function openTrackMenu(anchor: Element): void {
    const { left, bottom } = anchor.getBoundingClientRect();
    anchor.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: left, clientY: bottom })
    );
}

/**
 * Hands the keyboard to the row before the pointer opens its menu, so that closing the menu leaves it
 * there and not on a button that would take the next Space, and before a control that holds it is
 * removed.
 */
export function focusTrackRow(element: Element): void {
    element.closest<HTMLElement>('[role="row"]')?.focus({ preventScroll: true });
}
