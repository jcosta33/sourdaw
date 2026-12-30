import { type KeyboardEvent } from 'react';

const ITEM_SELECTOR = '[role="menuitemradio"]';
/** One line of choices as it stands on screen: what Left, Right, Home and End stay inside. */
const ROW_SELECTOR = '[data-step-row]';

const CARD_KEYS = new Set([
    'ArrowLeft',
    'ArrowRight',
    'ArrowUp',
    'ArrowDown',
    'Home',
    'End',
    'Enter',
    ' ',
    'Escape',
    'Tab',
]);

function getRowItems(row: Element): HTMLElement[] {
    return Array.from(row.querySelectorAll<HTMLElement>(ITEM_SELECTOR));
}

/** Where the card opens: the chosen key of its first row, or that row's first key. */
export function focusFirstStepChoice(card: HTMLElement): void {
    const row = card.querySelector(ROW_SELECTOR);
    const chosen = row?.querySelector<HTMLElement>(`${ITEM_SELECTOR}[aria-checked="true"]`);
    const target = chosen ?? row?.querySelector<HTMLElement>(ITEM_SELECTOR);
    target?.focus();
}

function getCentre(item: Element): number {
    const { left, width } = item.getBoundingClientRect();
    return left + width / 2;
}

function getNearestItem(row: Element, x: number): HTMLElement | undefined {
    let nearest: HTMLElement | undefined;
    for (const item of getRowItems(row)) {
        if (!nearest || Math.abs(getCentre(item) - x) < Math.abs(getCentre(nearest) - x)) {
            nearest = item;
        }
    }
    return nearest;
}

function moveWithinRow(items: HTMLElement[], index: number, key: string): HTMLElement | undefined {
    if (key === 'ArrowLeft') {
        return items.at(index - 1);
    }
    if (key === 'ArrowRight') {
        return items[(index + 1) % items.length];
    }
    return key === 'Home' ? items[0] : items.at(-1);
}

function moveFocus(card: HTMLElement, from: Element, key: string): void {
    const rows = Array.from(card.querySelectorAll(ROW_SELECTOR));
    const rowIndex = rows.findIndex((row) => row.contains(from));
    const row = rows[rowIndex];
    if (!row) {
        focusFirstStepChoice(card);
        return;
    }

    if (key === 'ArrowUp' || key === 'ArrowDown') {
        const nextRow = rows[rowIndex + (key === 'ArrowUp' ? -1 : 1)];
        if (nextRow) {
            getNearestItem(nextRow, getCentre(from))?.focus();
        }
        return;
    }

    const items = getRowItems(row);
    const index = items.findIndex((item) => item === from);
    moveWithinRow(items, index, key)?.focus();
}

// Of the chords, only those with Cmd or Ctrl, and Shift+Escape, are left to the app as they were pressed.
function isLeftToTheApp(event: KeyboardEvent): boolean {
    return event.ctrlKey || event.metaKey || (event.key === 'Escape' && event.shiftKey);
}

/** The card's keys. None of them goes on to the pattern, the transport or the arrangement behind it. */
export function handleStepCardKey(event: KeyboardEvent<HTMLElement>, onClose: () => void): void {
    if (!CARD_KEYS.has(event.key) || isLeftToTheApp(event)) {
        return;
    }
    event.preventDefault();
    event.stopPropagation();

    if (event.key === 'Escape' || event.key === 'Tab') {
        onClose();
        return;
    }

    const { currentTarget: card, target } = event;
    if (!(target instanceof HTMLElement)) {
        return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
        // The default is prevented above, so the key's own button does not click a second time.
        if (target.matches(ITEM_SELECTOR)) {
            target.click();
        }
        return;
    }
    moveFocus(card, target, event.key);
}
