import { type KeyboardEvent, type RefObject, useEffect, useRef } from 'react';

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
            return;
        }
        if (!hadOpenMenuRef.current) {
            return;
        }
        hadOpenMenuRef.current = false;
        const active = document.activeElement;
        if (active !== null && active !== document.body && active.isConnected) {
            return;
        }
        const container = rowContainerRef.current;
        if (container) {
            focusTrackRow(container);
        }
    }, [menuOpen]);

    return { rowContainerRef, focusRow };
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
