import { type ReactElement, type RefObject, useState } from 'react';

import { type useTimelineInteractions } from '../hooks/useTimelineInteractions';

function getTimelineCanvasClass(pointerInteraction: boolean): string {
    if (pointerInteraction) {
        return 'peer absolute inset-0 touch-none outline-none';
    }

    return 'peer absolute inset-0 touch-none outline-none focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring forced-colors:focus-visible:daw-forced-focus';
}

type TimelineCanvasProps = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    interactions: ReturnType<typeof useTimelineInteractions>;
    closeContextMenu: () => void;
};

export const TimelineCanvas = ({ canvasRef, interactions, closeContextMenu }: TimelineCanvasProps): ReactElement => {
    const [pointerInteraction, setPointerInteraction] = useState(false);

    return (
        <canvas
            ref={canvasRef}
            // `peer`: while it is pressed, the vertical scrollbar's thumb takes no pointer.
            className={getTimelineCanvasClass(pointerInteraction)}
            style={{ cursor: interactions.getCursor() }}
            aria-label="Timeline editor surface"
            aria-description="Arrangement timeline showing tracks, clips, and playhead position. Scroll to pan, Ctrl+scroll to zoom. Click to set playhead. Click clips to select. Double-click clip to edit."
            tabIndex={0}
            onFocus={() => setPointerInteraction(false)}
            onBlur={() => setPointerInteraction(false)}
            onKeyDown={() => setPointerInteraction(false)}
            onMouseDown={(e) => {
                closeContextMenu();
                interactions.handleMouseDown(e);
            }}
            onMouseMove={interactions.handleMouseMove}
            onMouseUp={interactions.handleMouseUp}
            onMouseLeave={interactions.handleMouseLeave}
            onDoubleClick={interactions.handleDoubleClick}
            onContextMenu={interactions.handleContextMenu}
            onPointerDown={(event) => {
                setPointerInteraction(true);
                interactions.handlePointerDown(event);
            }}
            onPointerMove={interactions.handlePointerMove}
            onPointerUp={interactions.handlePointerUp}
            onPointerCancel={interactions.handlePointerCancel}
        />
    );
};
