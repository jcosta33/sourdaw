/** The chord menu and picker close when the focus leaves them, so neither stays open while Delete is the clips'. */

import { type FocusEvent, type RefObject, useEffect, useRef } from 'react';

type CloseOnFocusLeave = {
    surfaceRef: RefObject<HTMLElement | null>;
    /** A choice is being written: the surface stays until it has settled. */
    pending: boolean;
    onLeave: () => void;
};

export function useCloseOnFocusLeave({ surfaceRef, pending, onLeave }: CloseOnFocusLeave) {
    // A choice that failed leaves the surface open: take back a focus that fell to the page meanwhile.
    const wasPendingRef = useRef(false);
    useEffect(() => {
        if (pending) {
            wasPendingRef.current = true;
            return;
        }
        if (!wasPendingRef.current) {
            return;
        }
        wasPendingRef.current = false;
        const surface = surfaceRef.current;
        if (!surface || surface.contains(document.activeElement)) {
            return;
        }
        if (document.activeElement === document.body) {
            surface.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
            return;
        }
        onLeave();
    }, [pending, surfaceRef, onLeave]);

    return (event: FocusEvent<HTMLElement>): void => {
        // The window losing the focus blurs too, and leaves the active element inside.
        const staysInside =
            event.currentTarget.contains(event.relatedTarget) || event.currentTarget.contains(document.activeElement);
        if (!pending && !staysInside) {
            onLeave();
        }
    };
}
