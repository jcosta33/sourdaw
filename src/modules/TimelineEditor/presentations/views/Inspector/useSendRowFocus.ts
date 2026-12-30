import { useLayoutEffect, useRef } from 'react';

/** A bus this person has just made from a Sends section, until that bus's own section appears. */
let createdBusAwaitingFocus: string | null = null;

/** Called before the bus is made: the Sends section it appears with takes focus. */
export const awaitCreatedBus = (busId: string): void => {
    createdBusAwaitingFocus = busId;
};

/** Gives up on one bus only, so a later one keeps its own claim. */
export const stopAwaitingCreatedBus = (busId: string): void => {
    if (createdBusAwaitingFocus === busId) {
        createdBusAwaitingFocus = null;
    }
};

// Stays outside the hook: compiled with it, the read moves after the clear and no claim is ever seen.
const takeCreatedBus = (): string | null => {
    const busId = createdBusAwaitingFocus;
    createdBusAwaitingFocus = null;
    return busId;
};

/**
 * Moves focus with the sends: to a send chosen from the add menu once its row
 * exists, to the add key when the row holding focus goes, and to the add key of
 * a bus made from here. Rows carry their key in `data-send-row`.
 */
export const useSendRowFocus = (trackId: string, rowKeys: readonly string[]) => {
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

    // Making a bus selects it, which replaces the section focus was in. The first section to appear
    // afterwards takes the claim, and drops it when it belongs to another track.
    useLayoutEffect(() => {
        const createdBus = takeCreatedBus();
        // Focus that went down with the old section is restored, never focus moved somewhere else.
        if (createdBus === trackId && document.activeElement === document.body) {
            addKeyRef.current?.focus();
        }
    }, [trackId]);

    useLayoutEffect(() => {
        const focused = focusedRowRef.current;
        if (focused !== null && !rowKeys.includes(focused)) {
            focusedRowRef.current = null;
            // A removed element sends no blur, so the noted row can be one focus has since left.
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
