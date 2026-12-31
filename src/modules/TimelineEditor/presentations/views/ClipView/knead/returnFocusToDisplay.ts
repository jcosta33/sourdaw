import { type RefCallback, type RefObject } from 'react';

/** For a button that takes itself away once pressed: the display takes its focus, unless it has moved on. */
export const returnFocusToDisplay =
    (displayRef: RefObject<HTMLCanvasElement | null>): RefCallback<HTMLButtonElement> =>
    (button) =>
    () => {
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
