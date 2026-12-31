import { type KeyboardEvent, useState } from 'react';

import { type GridCell, type GridMove, moveInGrid, NAME_COLUMN } from '../helpers/signalPathGrid';

export type CellHandlers = {
    'data-cell': string;
    tabIndex: 0 | -1;
    onFocus: () => void;
    onKeyDown: (event: KeyboardEvent) => void;
    onClick: () => void;
};

const keyOf = ({ band, column }: GridCell): string => `${band}:${column}`;

/** One tab stop for the grid: the cell last focused, else the chosen station. */
export function useSignalPathGrid(
    rows: readonly (readonly number[])[],
    chosen: GridCell,
    move: GridMove = moveInGrid
) {
    const [focused, setFocused] = useState<GridCell | null>(null);
    const tabCell = [focused, chosen].find((cell) => cell && rows[cell.band]?.includes(cell.column)) ?? {
        band: 0,
        column: NAME_COLUMN,
    };

    return (cell: GridCell, onClick: () => void): CellHandlers => ({
        'data-cell': keyOf(cell),
        tabIndex: keyOf(cell) === keyOf(tabCell) ? 0 : -1,
        onFocus: () => setFocused(cell),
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
}
