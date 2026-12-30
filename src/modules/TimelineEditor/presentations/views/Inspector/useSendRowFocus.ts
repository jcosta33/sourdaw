import { useLayoutEffect, useRef } from 'react';

/**
 * Moves focus with the sends: to a send chosen from the add menu once its row
 * exists, and to the add key when the row holding focus goes. Rows carry their
 * key in `data-send-row`.
 */
export const useSendRowFocus = (rowKeys: readonly string[]) => {
    const addKeyRef = useRef<HTMLButtonElement>(null);
    const rowsRef = useRef<HTMLDivElement>(null);
    const awaitedRowRef = useRef<string | null>(null);
    const focusedRowRef = useRef<string | null>(null);

    const focusAwaitedRow = (): boolean => {
        const rows = rowsRef.current?.querySelectorAll<HTMLElement>('[data-send-row]') ?? [];
        for (const row of rows) {
            if (row.dataset.sendRow === awaitedRowRef.current) {
                const slider = row.querySelector<HTMLElement>('[role="slider"]');
                slider?.focus();
                // A slider that is still hidden takes no focus, so its row stays awaited.
                if (document.activeElement !== slider) {
                    return false;
                }
                awaitedRowRef.current = null;
                return true;
            }
        }
        return false;
    };

    useLayoutEffect(() => {
        const focused = focusedRowRef.current;
        if (focused !== null && !rowKeys.includes(focused)) {
            focusedRowRef.current = null;
            // A field that closes sends no blur, so the noted row can be one focus has since left.
            if (document.activeElement === document.body) {
                addKeyRef.current?.focus();
            }
        }
        // The closed menu has handed focus back to the add key and the row arrived after it.
        // A new slider stays hidden until the commit that mounts it ends, so focus waits for that.
        if (awaitedRowRef.current !== null) {
            queueMicrotask(() => {
                if (document.activeElement === addKeyRef.current) {
                    focusAwaitedRow();
                }
            });
        }
    });

    return {
        addKeyRef,
        rowsRef,
        awaitRow: (rowKey: string | null): void => {
            awaitedRowRef.current = rowKey;
        },
        /** Gives up on one row only, so a later choice keeps its own claim. */
        stopAwaitingRow: (rowKey: string): void => {
            if (awaitedRowRef.current === rowKey) {
                awaitedRowRef.current = null;
            }
        },
        /** A row's menu is drawn outside it, so each row reports for itself rather than being read off the page. */
        noteFocusedRow: (rowKey: string | null): void => {
            focusedRowRef.current = rowKey;
        },
        handleMenuCloseAutoFocus: (event: Event): void => {
            if (focusAwaitedRow()) {
                event.preventDefault();
            }
        },
    };
};
