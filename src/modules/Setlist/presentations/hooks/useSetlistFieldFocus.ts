import { type MouseEvent, useRef } from 'react';

import { useFocusAfterCommit } from './useFocusAfterCommit';

/** The focus of the button that opens a field and is drawn in its place again once the field closes. */
export const useSetlistFieldFocus = () => {
    const openerRef = useRef<HTMLButtonElement>(null);
    const openedByKeyRef = useRef(false);
    const focusAfterCommit = useFocusAfterCommit();

    return {
        openerRef,
        noteOpening: (event: MouseEvent): void => {
            openedByKeyRef.current = event.detail === 0;
        },
        /**
         * Call when a key has closed the field. A pointer's opening is given nothing back: Space would press
         * the opener instead of reaching the transport. The key has to be claimed, or Enter would press the
         * opener it lands on.
         */
        returnFocusToOpener: (): void => {
            if (openedByKeyRef.current) {
                focusAfterCommit(() => openerRef.current?.focus());
            }
        },
    };
};
