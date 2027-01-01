import { useLayoutEffect, useRef, useState } from 'react';

/** The buttons of a header row's items by id, and the focus a key or a command asks one of them to take. */
export const useItemFocus = () => {
    const [focusRequest, setFocusRequest] = useState<{ itemId: string } | null>(null);
    const handledFocusRef = useRef<{ itemId: string } | null>(null);
    const buttonsRef = useRef(new Map<string, HTMLButtonElement>());

    // A requested item may only be mounted by the render the request causes.
    useLayoutEffect(() => {
        if (!focusRequest || handledFocusRef.current === focusRequest) {
            return;
        }
        const button = buttonsRef.current.get(focusRequest.itemId);
        if (button) {
            handledFocusRef.current = focusRequest;
            button.focus({ preventScroll: true });
        }
    });

    return {
        registerButton:
            (itemId: string) =>
            (button: HTMLButtonElement | null): (() => void) | undefined => {
                if (!button) {
                    return undefined;
                }
                buttonsRef.current.set(itemId, button);
                return () => {
                    buttonsRef.current.delete(itemId);
                };
            },
        requestFocus: (itemId: string): void => {
            setFocusRequest({ itemId });
        },
    };
};
