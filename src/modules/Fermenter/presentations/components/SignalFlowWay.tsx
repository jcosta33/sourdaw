/**
 * The way the signal takes through the Signal Flow grid, as 1px borders around the cells. It is drawn only
 * where the grid has its four columns, so it never crosses a cell's words.
 */
import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

export const WAY_COLUMNS = 4;

const SHOWN = 'pointer-events-none absolute hidden @min-[28.5rem]/flow:block';
// The way tells the order of the signal, so it has to be seen: the reference colour, not the grid's.
const FILL = 'bg-screen-reference forced-colors:bg-[CanvasText]';
const EDGE = 'border-screen-reference forced-colors:border-[CanvasText]';

export const WayLine = ({ className }: { className: string }): ReactElement => (
    <span aria-hidden="true" data-flow-way className={cn(SHOWN, FILL, className)} />
);

const WayCorner = ({ className }: { className: string }): ReactElement => (
    <span aria-hidden="true" data-flow-way className={cn(SHOWN, EDGE, className)} />
);

type CellWayProps = {
    /** The cell's row, counted over all three rows of cells, and its place in the row. */
    row: number;
    column: number;
    lastRow: number;
};

/**
 * What leads into and out of one cell, at the height of its first line: across the column gap, or, at the end
 * of a row, down into the row gap, back to the left edge and down into the next row.
 */
export const CellWay = ({ row, column, lastRow }: CellWayProps): ReactElement => (
    <>
        {column > 0 ? <WayLine className="top-[11px] -left-[18px] h-px w-[18px]" /> : null}
        {column === WAY_COLUMNS - 1 && row < lastRow ? (
            <WayCorner className="top-[11px] -right-1.5 -bottom-[9px] w-1.5 border-t border-r" />
        ) : null}
        {column === 0 && row > 0 ? (
            <>
                <WayLine className="-top-[9px] -left-1.5 h-px w-[calc(400%+66px)]" />
                <WayCorner className="-top-[9px] -left-1.5 h-5 w-1.5 border-b border-l" />
            </>
        ) : null}
    </>
);
