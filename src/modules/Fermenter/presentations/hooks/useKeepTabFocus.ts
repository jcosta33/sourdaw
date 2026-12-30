/**
 * Undo and redo can take away the control of the open tab that has the keyboard, and focus then falls to the
 * page, where Tab is an app shortcut and cannot lead back. This puts the keyboard on the open tab's key instead.
 */
import { type FocusEvent, useLayoutEffect, useRef } from 'react';

import { getDawTabId } from '#/components/daw/DawTabStrip';

type HeldFocus = { control: Element; deviceId: string; section: string };

type KeepTabFocus = {
    onFocus: (event: FocusEvent<HTMLElement>) => void;
    onBlur: () => void;
};

export function useKeepTabFocus(deviceId: string, section: string, tabIdPrefix: string): KeepTabFocus {
    const heldRef = useRef<HeldFocus | null>(null);

    // React sends no blur for a control it takes out of the page, so that one is still noted here. Focus that
    // leaves in any other way blurs first, which forgets it.
    useLayoutEffect(() => {
        const held = heldRef.current;
        if (!held || held.control.isConnected) {
            return;
        }
        heldRef.current = null;

        // Only focus that fell to the page is moved: a child that has moved it, such as the layer keys, stands.
        const fellToPage = document.activeElement === document.body;
        if (fellToPage && held.deviceId === deviceId && held.section === section) {
            document.getElementById(getDawTabId(tabIdPrefix, section))?.focus();
        }
    });

    return {
        onFocus: (event) => {
            // A popup's events reach the panel too, though it stands elsewhere on the page.
            const inPanel = event.currentTarget.contains(event.target);
            heldRef.current = inPanel ? { control: event.target, deviceId, section } : null;
        },
        onBlur: () => {
            heldRef.current = null;
        },
    };
}
