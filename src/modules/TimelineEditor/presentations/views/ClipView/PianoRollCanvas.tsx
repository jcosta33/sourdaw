import { type ComponentPropsWithoutRef, type ReactElement, type ReactNode, type RefObject } from 'react';

import { PITCH_RAIL_WIDTH, RULER_HEIGHT } from '../../helpers/pianoRollConstants';

type PianoRollCanvasProps = Pick<
    ComponentPropsWithoutRef<'canvas'>,
    | 'onMouseDown'
    | 'onMouseMove'
    | 'onMouseUp'
    | 'onMouseLeave'
    | 'onPointerCancel'
    | 'onBlur'
    | 'onDoubleClick'
    | 'onKeyDown'
    | 'onContextMenu'
> & {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    rulerRef: RefObject<HTMLCanvasElement | null>;
    contentWidth: number;
    contentHeight: number;
    cursor: string;
    /** Laid over the ruler and the grid, positioned from beat 0. */
    children: ReactNode;
};

export function PianoRollCanvas({
    canvasRef,
    rulerRef,
    contentWidth,
    contentHeight,
    cursor,
    children,
    ...events
}: PianoRollCanvasProps): ReactElement {
    return (
        // The wrapper keeps all beats reachable, even when the backing store
        // only fits the visible canvas slice. Both canvases share its one cell.
        <div
            className="relative grid flex-1 grid-cols-[minmax(0,1fr)] overflow-x-clip"
            style={{ minWidth: contentWidth, height: contentHeight }}
        >
            {/*
             * The canvas sticks to the right edge of the pitch rail while the
             * wrapper scrolls past it. The offset and renderer share one rail
             * width so the drawn slice lines up with the visible slice.
             */}
            <canvas
                ref={canvasRef}
                className="sticky col-start-1 row-start-1 self-start justify-self-start outline-none focus-visible:outline-none"
                style={{ left: PITCH_RAIL_WIDTH, cursor, height: contentHeight }}
                tabIndex={0}
                // Global shortcut routing admits editor-safe keys on this
                // surface and skips keys the canvas claims with preventDefault.
                data-canvas-editor=""
                aria-label="Piano roll editor"
                {...events}
            />
            <canvas
                ref={rulerRef}
                aria-hidden="true"
                className="pointer-events-none sticky top-0 col-start-1 row-start-1 self-start justify-self-start"
                style={{ left: PITCH_RAIL_WIDTH, height: RULER_HEIGHT }}
            />
            {children}
        </div>
    );
}
