/** The slice of a keyboard event the helper reads, so React's synthetic event fits without importing React. */
type RovingRowKeyEvent = {
    key: string;
    target: EventTarget;
    currentTarget: HTMLElement;
    preventDefault: () => void;
    stopPropagation: () => void;
};

type RovingRowAxis = 'vertical' | 'horizontal';
type RowSiblingDirection = 'previous' | 'next';

const NEIGHBOUR_KEYS: Record<RovingRowAxis, { previous: string; next: string }> = {
    vertical: { previous: 'ArrowUp', next: 'ArrowDown' },
    horizontal: { previous: 'ArrowLeft', next: 'ArrowRight' },
};

const findRowSibling = (row: HTMLElement, direction: RowSiblingDirection): HTMLElement | null => {
    let neighbour = direction === 'next' ? row.nextElementSibling : row.previousElementSibling;
    while (neighbour !== null) {
        if (neighbour instanceof HTMLElement && neighbour.getAttribute('role') === 'row') {
            return neighbour;
        }
        neighbour = direction === 'next' ? neighbour.nextElementSibling : neighbour.previousElementSibling;
    }
    return null;
};

/**
 * Keyboard operation for a focusable row of a roving-tabindex grid whose rows
 * are DOM siblings: the arrows along `axis` move focus to the next or previous
 * sibling with `role="row"`, skipping non-row siblings, and Enter or Space
 * activates the focused row as a click on it does. Keys typed into a control
 * inside the row stay with that control.
 *
 * A handled key is claimed, so Space does not also toggle transport play and
 * Enter does not also stop it in the window shortcut layer.
 */
export const handleRovingRowKeyDown = (event: RovingRowKeyEvent, axis: RovingRowAxis, onActivate: () => void): void => {
    if (event.target !== event.currentTarget) {
        return;
    }
    const keys = NEIGHBOUR_KEYS[axis];
    if (event.key === keys.previous || event.key === keys.next) {
        event.preventDefault();
        event.stopPropagation();
        const row = event.currentTarget;
        const neighbour = findRowSibling(row, event.key === keys.next ? 'next' : 'previous');
        neighbour?.focus();
        return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        event.stopPropagation();
        onActivate();
    }
};
