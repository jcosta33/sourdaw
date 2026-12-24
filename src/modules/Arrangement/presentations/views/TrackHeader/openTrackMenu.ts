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
