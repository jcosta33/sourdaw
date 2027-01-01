/** A held pointer that has not been this far from where it went down is still a press and not a drag. */
export const DRAG_THRESHOLD_PX = 3;

/**
 * One per press. The threshold only starts the drag: until the pointer has once been that far away
 * there is none, and from then on the item follows by the full distance from the press. Null means the
 * item keeps the values it had, before the start and again on the point of the press.
 */
export const createDragTracker = (pressClientX: number): ((clientX: number) => number | null) => {
    let hasStarted = false;

    return (clientX) => {
        const deltaPx = clientX - pressClientX;
        hasStarted = hasStarted || Math.abs(deltaPx) >= DRAG_THRESHOLD_PX;
        return hasStarted && deltaPx !== 0 ? deltaPx : null;
    };
};
