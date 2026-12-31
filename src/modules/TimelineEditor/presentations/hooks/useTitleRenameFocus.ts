import { type KeyboardEvent, useLayoutEffect, useRef } from 'react';

/**
 * Puts a keyboard user back on the title once a key closes its rename field. A rename opened with the
 * mouse leaves focus on the page, so Space stays with the transport.
 */
export function useTitleRenameFocus(editing: boolean) {
    const titleRef = useRef<HTMLButtonElement>(null);
    const openedByKeyboardRef = useRef(false);
    const returnToTitleRef = useRef(false);

    useLayoutEffect(() => {
        if (!editing && returnToTitleRef.current) {
            returnToTitleRef.current = false;
            titleRef.current?.focus();
        }
    }, [editing]);

    return {
        titleRef,
        /** Takes the click that opened the field; a key press clicks with no pointer detail. */
        noteOpening: (click: { detail: number }): void => {
            openedByKeyboardRef.current = click.detail === 0;
        },
        noteKeyClose: (): void => {
            returnToTitleRef.current = openedByKeyboardRef.current;
        },
        /** A held Enter would otherwise click the title it was just returned to on every repeat. */
        ignoreRepeatedEnter: (press: KeyboardEvent<HTMLButtonElement>): void => {
            if (press.key === 'Enter' && press.repeat) {
                press.preventDefault();
            }
        },
    };
}
