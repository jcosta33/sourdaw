import { type KeyboardEvent, type MouseEvent, useRef } from 'react';

type ReadoutFocusReturn = {
    onTriggerClick: (event: MouseEvent) => void;
    onContentKeyDownCapture: (event: KeyboardEvent) => void;
    onContentPointerDownCapture: () => void;
    onCloseAutoFocus: (event: Event) => void;
};

/**
 * Closing a readout's popover puts focus back on the readout if a key opened it, or if Tab was since
 * pressed inside. After a pointer alone, focus stays off the readout, so that Space and Enter reach
 * the transport again.
 */
export const useReadoutFocusReturn = (open: boolean): ReadoutFocusReturn => {
    const openedByPointerRef = useRef(false);
    const tabbedRef = useRef(false);

    return {
        onTriggerClick: (event) => {
            if (!open) {
                // A click a key made counts no presses.
                openedByPointerRef.current = event.detail > 0;
                tabbedRef.current = false;
            }
        },
        onContentKeyDownCapture: (event) => {
            // With Cmd, Ctrl or Alt, Tab belongs to the system and is no move to the keyboard.
            if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) {
                tabbedRef.current = true;
            }
        },
        onContentPointerDownCapture: () => {
            tabbedRef.current = false;
        },
        onCloseAutoFocus: (event) => {
            if (openedByPointerRef.current && !tabbedRef.current) {
                event.preventDefault();
            }
        },
    };
};
