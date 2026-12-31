import { type MouseEvent, useRef } from 'react';
import { flushSync } from 'react-dom';

/** The focus of the button that opens a field and is drawn in its place again once the field closes. */
export const useSetlistFieldFocus = () => {
    const openerRef = useRef<HTMLButtonElement>(null);
    const openedByKeyRef = useRef(false);

    return {
        openerRef,
        noteOpening: (event: MouseEvent): void => {
            openedByKeyRef.current = event.detail === 0;
        },
        /**
         * Runs a key's handling in the field and, where that closed it, gives the focus back to the opener.
         * A pointer's opening is given nothing back: Space would press the opener instead of reaching the
         * transport. The key has to be claimed, or Enter would press the opener it lands on.
         */
        returnFocusAfter: (handleKey: () => void): void => {
            flushSync(handleKey);
            if (openedByKeyRef.current) {
                openerRef.current?.focus();
            }
        },
    };
};
