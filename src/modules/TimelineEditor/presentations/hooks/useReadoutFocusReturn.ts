import { type MouseEvent, useRef } from 'react';

type ReadoutFocusReturn = {
    onTriggerClick: (event: MouseEvent) => void;
    onCloseAutoFocus: (event: Event) => void;
};

/**
 * Closing a readout's popover puts focus back on the readout only if a key opened it. After a pointer
 * opened it, focus stays off the readout, so that Space and Enter reach the transport again.
 */
export const useReadoutFocusReturn = (open: boolean): ReadoutFocusReturn => {
    const openedByPointerRef = useRef(false);

    return {
        onTriggerClick: (event) => {
            if (!open) {
                // A click a key made counts no presses.
                openedByPointerRef.current = event.detail > 0;
            }
        },
        onCloseAutoFocus: (event) => {
            if (openedByPointerRef.current) {
                event.preventDefault();
            }
        },
    };
};
