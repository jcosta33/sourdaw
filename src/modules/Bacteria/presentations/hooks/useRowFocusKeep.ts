import { useEffect, useRef } from 'react';

/** The row whose key has focus, and whether that key was pressed to remove the row. */
type HeldRow = { row: number; pressed: boolean };

/**
 * Keeps focus in a list of rows, each with one key, when a row goes: after a press or an undo the key that
 * took the row's place has it. A press on the last row hands it to the key after the list; an undo of the
 * last row hands it to the row before.
 */
export function useRowFocusKeep(rowCount: number) {
    const listRef = useRef<HTMLUListElement>(null);
    const afterRef = useRef<HTMLButtonElement>(null);
    const heldRef = useRef<HeldRow | null>(null);

    useEffect(() => {
        const held = heldRef.current;
        if (!held) {
            return;
        }
        const keys = Array.from(listRef.current?.querySelectorAll('button') ?? []);
        // The write lands later, and focus is only lost once the focused key itself is gone.
        if (document.activeElement !== document.body) {
            const row = keys.findIndex((key) => key === document.activeElement);
            heldRef.current = row < 0 ? held : { ...held, row };
            return;
        }
        heldRef.current = null;
        const neighbour = keys[held.row] ?? (held.pressed ? undefined : keys.at(-1));
        (neighbour ?? afterRef.current)?.focus();
    }, [rowCount]);

    const rowKeyHandlers = (row: number) => ({
        onFocus: () => {
            heldRef.current = { row, pressed: false };
        },
        // Focus that moves on by itself cancels the move owed once the row is gone.
        onBlur: () => {
            heldRef.current = null;
        },
    });

    /** A press owes the move even where pressing a key does not focus it. */
    const press = (row: number): void => {
        heldRef.current = { row, pressed: true };
    };

    return { listRef, afterRef, rowKeyHandlers, press };
}
