import { type KeyboardEvent, type SyntheticEvent } from 'react';

export type StripMenuAnchor = { x: number; y: number; keyboardOpen: boolean };

/** Every entry of a menu, check items included. */
export const MENU_ITEM_SELECTOR = '[role^="menuitem"]';

export function isContextMenuKey(event: KeyboardEvent): boolean {
    return event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);
}

/** Keeps a request for a context menu from the strip around a control, which would open its own. */
export function containContextMenuRequest(event: SyntheticEvent): void {
    event.preventDefault();
    event.stopPropagation();
}

export function containContextMenuKey(event: KeyboardEvent): void {
    if (isContextMenuKey(event)) {
        containContextMenuRequest(event);
    }
}

/** Delete or Backspace with no modifier, the keys that remove what holds the focus. */
export function isRemoveKey(event: KeyboardEvent): boolean {
    const isDeletion = event.key === 'Delete' || event.key === 'Backspace';
    return isDeletion && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
}

/**
 * Keeps the remove keys from the app, whose own Delete takes the selected clips. The default action
 * stays, so a text field still edits with them.
 */
export function containRemoveKey(event: KeyboardEvent): void {
    if (isRemoveKey(event)) {
        event.stopPropagation();
    }
}

/** Where the strip menu opens for a key pressed on the strip itself; `null` for any other key or target. */
export function stripMenuAnchorFromKey(event: KeyboardEvent<HTMLElement>): StripMenuAnchor | null {
    if (event.target !== event.currentTarget || !isContextMenuKey(event)) {
        return null;
    }
    event.preventDefault();
    event.stopPropagation();
    const bounds = event.currentTarget.getBoundingClientRect();
    return { x: bounds.left, y: bounds.top, keyboardOpen: true };
}

export function focusFirstMenuItem(menu: HTMLElement | null): void {
    menu?.querySelector<HTMLButtonElement>(`${MENU_ITEM_SELECTOR}:not([disabled])`)?.focus();
}

export function handleMenuArrowKeys(event: KeyboardEvent<HTMLDivElement>): void {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        return;
    }
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(MENU_ITEM_SELECTOR));
    const ownerDoc = event.currentTarget.ownerDocument;
    const current = items.findIndex((item) => item === ownerDoc.activeElement);
    let next: number;
    if (event.key === 'Home' || (current < 0 && event.key === 'ArrowDown')) {
        next = 0;
    } else if (event.key === 'End' || current < 0) {
        next = items.length - 1;
    } else {
        const direction = event.key === 'ArrowDown' ? 1 : -1;
        next = (current + direction + items.length) % items.length;
    }
    event.preventDefault();
    event.stopPropagation();
    items[next]?.focus();
}
