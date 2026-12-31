import { useRef } from 'react';

type TitleRenameFocus = {
    titleRef: (title: HTMLButtonElement | null) => void;
    /** Takes the click that opened the field; a key press clicks with no pointer detail. */
    noteOpening: (click: { detail: number }) => void;
    /** Called when a key closes the field, before the title takes its place again. */
    noteKeyClose: () => void;
};

/**
 * A rename opened with the mouse leaves focus on the page, so Space stays with the transport.
 */
export const useTitleRenameFocus = (): TitleRenameFocus => {
    const openedByKeyboard = useRef(false);
    const titleTakesFocus = useRef(false);

    return {
        titleRef: (title) => {
            if (title !== null && titleTakesFocus.current) {
                titleTakesFocus.current = false;
                title.focus();
            }
        },
        noteOpening: (click) => {
            openedByKeyboard.current = click.detail === 0;
        },
        noteKeyClose: () => {
            titleTakesFocus.current = openedByKeyboard.current;
        },
    };
};
