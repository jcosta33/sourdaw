import { type KeyboardEvent, useEffect, useRef, useState } from 'react';

import { type GridCell, type GridMove, moveInGrid, NAME_COLUMN } from '../helpers/signalPathGrid';

export type CellHandlers = {
    'data-cell': string;
    tabIndex: 0 | -1;
    onFocus: () => void;
    onBlur: () => void;
    onKeyDown: (event: KeyboardEvent) => void;
    onClick: () => void;
};

const keyOf = ({ band, column }: GridCell): string => `${band}:${column}`;

/**
 * One tab stop for the grid: the cell last focused, else the chosen station. Focus that goes with a cell which
 * leaves the grid moves to that stop.
 */
export function useSignalPathGrid(rows: readonly (readonly number[])[], chosen: GridCell, move: GridMove = moveInGrid) {
    const gridRef = useRef<HTMLDivElement>(null);
    const holdsFocusRef = useRef(false);
    const [focused, setFocused] = useState<GridCell | null>(null);
    const tabCell = [focused, chosen].find((cell) => cell && rows[cell.band]?.includes(cell.column)) ?? {
        band: 0,
        column: NAME_COLUMN,
    };

    // A focused button that is taken out of the page sends no blur, so a cell still counted as focused while
    // the page body has focus is one that has gone.
    useEffect(() => {
        if (!holdsFocusRef.current || document.activeElement !== document.body) {
            return;
        }
        holdsFocusRef.current = false;
        gridRef.current?.querySelector<HTMLElement>('[tabindex="0"]')?.focus();
    });

    const cellHandlers = (cell: GridCell, onClick: () => void): CellHandlers => ({
        'data-cell': keyOf(cell),
        tabIndex: keyOf(cell) === keyOf(tabCell) ? 0 : -1,
        onFocus: () => {
            holdsFocusRef.current = true;
            setFocused(cell);
        },
        onBlur: () => {
            holdsFocusRef.current = false;
        },
        onClick,
        onKeyDown: (event) => {
            const next = move(rows, cell, event.key);
            if (!next) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            const grid = event.currentTarget.closest('[role="grid"]');
            grid?.querySelector<HTMLElement>(`[data-cell="${keyOf(next)}"]`)?.focus();
        },
    });

    return { gridRef, cellHandlers };
}
