/** How the keys work an open chord menu: the arrows move in it, Escape closes it and Tab leaves it. */

import { type KeyboardEvent, type RefObject } from 'react';

import { type ContextMenuState, PAGE_CONTROL_SELECTOR } from './chordTrackModel';

type ChordMenuKeyContext = {
    menuRef: RefObject<HTMLDivElement | null>;
    /** The control Tab steps on from when it leaves the menu. */
    menuAnchorRef: RefObject<HTMLElement | null>;
    setContextMenu: (contextMenu: ContextMenuState) => void;
    closeContextMenu: (restoreFocus: boolean) => void;
};

const nextMenuItemIndex = (key: string, currentIndex: number, length: number): number | null => {
    if (key === 'ArrowDown') {
        return (currentIndex + 1) % length;
    }
    if (key === 'ArrowUp') {
        return (currentIndex - 1 + length) % length;
    }
    if (key === 'Home') {
        return 0;
    }
    if (key === 'End') {
        return length - 1;
    }
    return null;
};

const handleMenuTab = (context: ChordMenuKeyContext, event: KeyboardEvent<HTMLDivElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    const opener = context.menuAnchorRef.current;
    const pageControls = Array.from(document.querySelectorAll<HTMLElement>(PAGE_CONTROL_SELECTOR)).filter(
        (control) => control.tabIndex >= 0 && !context.menuRef.current?.contains(control)
    );
    const openerIndex = opener ? pageControls.indexOf(opener) : -1;
    const nextIndex = openerIndex + (event.shiftKey ? -1 : 1);
    const nextControl = openerIndex >= 0 ? pageControls[nextIndex] : undefined;
    // Tab moves on by itself, so nothing is given back first.
    context.setContextMenu({ kind: 'none' });
    nextControl?.focus();
};

const focusNextMenuItem = (context: ChordMenuKeyContext, event: KeyboardEvent<HTMLDivElement>): void => {
    const items = Array.from(
        context.menuRef.current?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)') ?? []
    );
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    const nextIndex = nextMenuItemIndex(event.key, currentIndex, items.length);
    if (nextIndex === null) {
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    items[nextIndex]?.focus();
};

export const handleChordMenuKeyDown = (context: ChordMenuKeyContext, event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        context.closeContextMenu(true);
        return;
    }
    if (event.key === 'Tab') {
        handleMenuTab(context, event);
        return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
        event.stopPropagation();
        return;
    }
    focusNextMenuItem(context, event);
};
