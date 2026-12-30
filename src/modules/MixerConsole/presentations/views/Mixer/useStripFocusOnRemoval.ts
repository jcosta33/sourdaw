import { type RefObject, useLayoutEffect, useRef } from 'react';

const findOpenedPanel = (control: HTMLElement): HTMLElement | null => {
    const panelId = control.getAttribute('aria-controls');
    if (panelId === null) {
        return null;
    }
    return document.getElementById(panelId);
};

const handFocusToStrip = (control: HTMLElement): void => {
    const panel = findOpenedPanel(control);
    if (control.contains(document.activeElement) || panel?.contains(document.activeElement)) {
        control.closest<HTMLElement>('[role="row"]')?.focus();
    }
};

/**
 * For a control that can vanish while it, or the panel it opened, holds the focus: its strip takes the
 * focus, which would otherwise drop to the document body.
 */
export function useStripFocusOnRemoval<Control extends HTMLElement>(): RefObject<Control | null> {
    const ref = useRef<Control>(null);

    // A layout effect is cleaned up while the control is still in the document.
    useLayoutEffect(() => {
        const control = ref.current;
        return () => {
            if (control) {
                handFocusToStrip(control);
            }
        };
    }, []);

    return ref;
}
