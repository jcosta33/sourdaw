/** Nearer than this to where it went down, a held pointer is still a press and not a drag. */
export const DRAG_THRESHOLD_PX = 3;

/**
 * How far a drag has travelled from its press, or null while the pointer is within the threshold,
 * where the item keeps the values it had, after a drag out and back too.
 */
export const readDragDelta = (startClientX: number, clientX: number): number | null => {
    const deltaPx = clientX - startClientX;
    return Math.abs(deltaPx) < DRAG_THRESHOLD_PX ? null : deltaPx;
};
