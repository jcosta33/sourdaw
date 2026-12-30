import { type RefObject, useEffect, useLayoutEffect, useRef } from 'react';

/** Whether the row, its menu or the popover it controls holds the focus. */
function holdsFocus(row: HTMLElement, menu: HTMLElement | null): boolean {
    const popupId = row.getAttribute('aria-controls');
    const popup = popupId === null ? null : document.getElementById(popupId);
    return [row, menu, popup].some((owner) => owner?.contains(document.activeElement) === true);
}

/** Who may take the focus of a leaving row: the rows after it, then those before it, then the add button. */
function readFocusHeirs(rowId: string, menuRef: RefObject<HTMLDivElement | null>): HTMLElement[] {
    const row = document.querySelector<HTMLElement>(`[data-insert-row="${rowId}"]`);
    const section = row?.closest('[data-inserts]');
    if (!row || !section || !holdsFocus(row, menuRef.current)) {
        return [];
    }
    const rows = Array.from(section.querySelectorAll<HTMLElement>('[data-insert-row]'));
    const index = rows.indexOf(row);
    const heirs = rows.slice(index + 1).concat(rows.slice(0, index).toReversed());
    const addButton = section.querySelector<HTMLElement>('[data-insert-add]');
    if (addButton) {
        heirs.push(addButton);
    }
    return heirs;
}

/**
 * Hands the focus on when a row leaves while holding it, whoever removed it. A focus left on the page
 * itself would let the next Delete act on the arrangement's clips.
 */
export function useInsertFocusHandoff(rowId: string, menuRef: RefObject<HTMLDivElement | null>): void {
    const heirsRef = useRef<HTMLElement[]>([]);

    // A layout cleanup runs while the leaving row is still in the page and still holds the focus.
    useLayoutEffect(
        () => () => {
            heirsRef.current = readFocusHeirs(rowId, menuRef);
        },
        [rowId, menuRef]
    );

    // By now every row leaving with this one is gone, so the first heir still in the page stays.
    useEffect(
        () => () => {
            heirsRef.current.find((heir) => heir.isConnected)?.focus();
        },
        []
    );
}
