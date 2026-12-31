import { type RefObject, useRef } from 'react';
import { flushSync } from 'react-dom';

type TitleRenameFocus = {
    titleRef: RefObject<HTMLButtonElement | null>;
    /** Takes the click that opened the field; a key press clicks with no pointer detail. */
    noteOpening: (click: { detail: number }) => void;
    /** Closes the field from a key, and puts a keyboard user back on the title. */
    closeFromKey: (close: () => void) => void;
};

/**
 * A rename opened with the mouse leaves focus on the page, so Space stays with the transport.
 */
export const useTitleRenameFocus = (): TitleRenameFocus => {
    const titleRef = useRef<HTMLButtonElement>(null);
    const openedByKeyboard = useRef(false);

    return {
        titleRef,
        noteOpening: (click) => {
            openedByKeyboard.current = click.detail === 0;
        },
        closeFromKey: (close) => {
            flushSync(close);
            if (openedByKeyboard.current) {
                titleRef.current?.focus();
            }
        },
    };
};
