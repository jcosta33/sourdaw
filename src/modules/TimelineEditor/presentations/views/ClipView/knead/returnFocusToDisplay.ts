import { type RefObject } from 'react';

/**
 * For a button that takes itself away once pressed, called as its ref is let go: the display takes its focus,
 * unless it has moved on.
 */
export const returnFocusToDisplay = (
    button: HTMLButtonElement | null,
    displayRef: RefObject<HTMLCanvasElement | null>
): void => {
    if (!button || document.activeElement !== button) {
        return;
    }
    // The button is still in the document here. Where the focus has fallen once it is gone decides.
    queueMicrotask(() => {
        if (document.activeElement === document.body) {
            displayRef.current?.focus();
        }
    });
};
