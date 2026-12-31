import { type BacteriaBand } from '../../models/BacteriaPatch';

import { type LaneState, SIGNAL_MODULES } from './signalPathLayout';

/** A cell of the grid: the band's name in column -1, the rest are stations. */
export type GridCell = { band: number; column: number };

export const NAME_COLUMN = -1;

/** The columns of each band's row: its name, then every station it has. */
export const gridRows = (bands: readonly BacteriaBand[], states: readonly LaneState[]): number[][] =>
    bands.map((band, index) => {
        const stations = SIGNAL_MODULES.flatMap((station, column) =>
            states[index] !== 'unused' || band[station.flag] ? [column] : []
        );
        return [NAME_COLUMN, ...stations];
    });

type Move = (rows: readonly (readonly number[])[], from: GridCell) => GridCell;

function along(rows: readonly (readonly number[])[], { band, column }: GridCell, step: number): GridCell {
    const row = rows[band] ?? [];
    const next = row[row.indexOf(column) + step];
    return { band, column: next ?? column };
}

/** The nearest row that way which has a station in this column. */
function across(rows: readonly (readonly number[])[], { band, column }: GridCell, step: 1 | -1): GridCell {
    for (let other = band + step; other >= 0 && other < rows.length; other += step) {
        if (rows[other]?.includes(column)) {
            return { band: other, column };
        }
    }
    return { band, column };
}

const MOVES: ReadonlyMap<string, Move> = new Map<string, Move>([
    ['ArrowLeft', (rows, from) => along(rows, from, -1)],
    ['ArrowRight', (rows, from) => along(rows, from, 1)],
    ['ArrowUp', (rows, from) => across(rows, from, -1)],
    ['ArrowDown', (rows, from) => across(rows, from, 1)],
    ['Home', (rows, { band }) => ({ band, column: rows[band]?.[0] ?? NAME_COLUMN })],
    ['End', (rows, { band }) => ({ band, column: rows[band]?.at(-1) ?? NAME_COLUMN })],
]);

export const moveInGrid = (rows: readonly (readonly number[])[], from: GridCell, key: string): GridCell | undefined =>
    MOVES.get(key)?.(rows, from);

export type GridMove = typeof moveInGrid;

/** Where one band's stations wrap: Up and Down go a line of them, and past the first line to the name. */
export const moveInWrappedRow =
    (perLine: number): GridMove =>
    (rows, from, key) => {
        if (key !== 'ArrowUp' && key !== 'ArrowDown') {
            return moveInGrid(rows, from, key);
        }
        const cells = rows[from.band] ?? [];
        const at = cells.indexOf(from.column);
        const step = key === 'ArrowUp' ? -perLine : perLine;
        // The name stands first, on a line of its own above the first station.
        const next = at === 0 ? Math.max(0, Math.sign(step)) : Math.max(0, at + step);
        return { band: from.band, column: cells[next] ?? from.column };
    };
