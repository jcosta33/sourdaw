import { type KeyboardEvent, type RefObject, useEffect, useRef } from 'react';

import { focusLandmarkIfUnfocused } from '#/components/ui/dialog';
import { isKeyboardEditableTarget } from '#/modules/CommandInterface/useCases';

/**
 * Asks the enclosing track menu to open against `anchor`, at its lower left corner, for a press that
 * carries no pointer position of its own.
 */
export function openTrackMenu(anchor: Element): void {
    const { left, bottom } = anchor.getBoundingClientRect();
    anchor.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: left, clientY: bottom })
    );
}

/**
 * Hands the keyboard to the row before the pointer opens its menu, so that closing the menu leaves it
 * there and not on a button that would take the next Space, and before a control that holds it is
 * removed.
 */
export function focusTrackRow(element: Element): void {
    element.closest<HTMLElement>('[role="row"]')?.focus({ preventScroll: true });
}

function isFocusAdrift(): boolean {
    const active = document.activeElement;
    return active === null || active === document.body || !active.isConnected;
}

type TrackRowMenuFocus = {
    rowContainerRef: RefObject<HTMLDivElement | null>;
    focusRow: () => void;
};

export function useTrackRowMenuFocus(menuOpen: boolean): TrackRowMenuFocus {
    const rowContainerRef = useRef<HTMLDivElement>(null);
    const hadOpenMenuRef = useRef(false);

    const focusRow = () => {
        const container = rowContainerRef.current;
        if (container) {
            focusTrackRow(container);
        }
    };

    // An outside press can move focus after the menu has restored it, and an action can remove the
    // element it restored. Only an adrift focus belongs to the row; another control keeps its own.
    useEffect(() => {
        if (menuOpen) {
            hadOpenMenuRef.current = true;
            return undefined;
        }
        if (!hadOpenMenuRef.current) {
            return undefined;
        }
        hadOpenMenuRef.current = false;
        const frame = requestAnimationFrame(() => {
            if (!isFocusAdrift()) {
                return;
            }
            const container = rowContainerRef.current;
            if (!container?.isConnected) {
                return;
            }
            focusTrackRow(container);
        });
        return () => cancelAnimationFrame(frame);
    }, [menuOpen]);

    return { rowContainerRef, focusRow };
}

/**
 * Restores an adrift focus after a row-menu removal, once the targeted row is actually gone. A
 * refused removal still resolves, and a control that took focus meanwhile keeps it.
 */
export function restoreTrackListFocusAfterRemoval(trackId: string, rowContainer: Element | null): void {
    requestAnimationFrame(() => {
        if (rowContainer?.isConnected) {
            return;
        }
        const rows = Array.from(
            document.querySelectorAll<HTMLElement>('[role="grid"][aria-label="Track list"] [data-track-id]')
        );
        if (rows.some((row) => row.getAttribute('data-track-id') === trackId)) {
            return;
        }
        if (!isFocusAdrift()) {
            return;
        }
        const firstRow = rows[0];
        if (firstRow) {
            firstRow.focus({ preventScroll: true });
            return;
        }
        focusLandmarkIfUnfocused();
    });
}

export function handleRowMenuKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
        return;
    }
    const target = event.target;
    if (!(target instanceof Element) || isKeyboardEditableTarget(target)) {
        return;
    }
    const menu = event.currentTarget;
    if (target.closest('[role="menu"]') !== menu) {
        return;
    }
    const entries = Array.from(
        menu.querySelectorAll<HTMLElement>(
            '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], button'
        )
    ).filter(
        (entry) =>
            entry.closest('[role="menu"]') === menu &&
            !entry.hasAttribute('disabled') &&
            entry.getAttribute('aria-disabled') !== 'true'
    );
    if (entries.length === 0) {
        return;
    }
    const current = document.activeElement instanceof HTMLElement ? entries.indexOf(document.activeElement) : -1;
    let nextIndex: number;
    if (event.key === 'ArrowDown') {
        nextIndex = (current + 1) % entries.length;
    } else if (current <= 0) {
        nextIndex = entries.length - 1;
    } else {
        nextIndex = current - 1;
    }
    event.preventDefault();
    event.stopPropagation();
    entries[nextIndex]?.focus();
}
