/**
 * The life of a drag on a tab's picture: it starts from the values held at the press, so a press alone moves
 * nothing, and Escape, a cancelled or lost pointer and the picture going away end it. Those put the held values
 * back, save the picture going away, and save a value changed elsewhere since the drag wrote it. The window
 * losing focus or the page being hidden ends it too, keeping the values reached. What a press takes and what a
 * movement means are the picture's own.
 *
 * A moved track leaves only the writers of the last render accepted, so those write while the store holds what
 * the drag last stored. Otherwise those of the press do, which the panel refuses once the device under the drag
 * is another. A write refused while the track moves ends the drag's writing until release.
 */
import { type PointerEvent, type RefObject, useLayoutEffect, useRef } from 'react';

import { watchDragEscape } from '#/utils/UI/watchDragEscape';

import { watchPageLeave } from './watchPageLeave';

/** The values one drag can move, each under its own name. */
type DragValues = Record<string, number>;

export type PictureGesture<Values extends DragValues, Write> = {
    held: Values;
    /** The values with the pointer this far from the press, in CSS pixels; `up` counts upwards. */
    valuesAt: (across: number, up: number) => Values;
    /** Writes what differs between the two, with the writers it is given. */
    send: (next: Values, sent: Values, write: Write) => void;
    /** The same values as the store holds them at the moment of asking. */
    read: () => Values;
};

/** Takes a press, or answers `null` where the press is on nothing that can be dragged. */
export type BeginPictureGesture<Values extends DragValues, Write> = (
    event: PointerEvent<HTMLElement>,
    bounds: DOMRect
) => PictureGesture<Values, Write> | null;

type DragWriters<Write> = {
    /** The writers as they were at the press. */
    pressWrite: Write;
    /** The writers of the last render. */
    latestWrite: RefObject<Write>;
};

type Drag<Values extends DragValues, Write> = DragWriters<Write> & {
    pointerId: number;
    pointerX: number;
    pointerY: number;
    gesture: PictureGesture<Values, Write>;
    sent: Values;
    /** What the store held right after the drag last wrote each value: a write can be bounded. */
    stored: Values;
    stopWatching: () => void;
};

export type PictureDragHandlers = {
    onPointerDown: (event: PointerEvent<HTMLElement>) => void;
    onPointerMove: (event: PointerEvent<HTMLElement>) => void;
    onPointerUp: (event: PointerEvent<HTMLElement>) => void;
    onPointerCancel: (event: PointerEvent<HTMLElement>) => void;
    onLostPointerCapture: (event: PointerEvent<HTMLElement>) => void;
};

/** A copy of `values` with those that `takes` names taken from `replacement`. */
function replaceWhere<Values extends DragValues>(
    values: Values,
    replacement: Values,
    takes: (key: keyof Values) => boolean
): Values {
    const result: Values = Object.assign({}, values);
    for (const key in replacement) {
        if (takes(key)) {
            result[key] = replacement[key];
        }
    }
    return result;
}

/** Whether every value in `current` is still the one the drag stored. */
function holds<Values extends DragValues>(current: Values, stored: Values): boolean {
    for (const key in stored) {
        if (current[key] !== stored[key]) {
            return false;
        }
    }
    return true;
}

function send<Values extends DragValues, Write>(drag: Drag<Values, Write>, next: Values): void {
    const { gesture, sent, pressWrite, latestWrite } = drag;
    const before = gesture.read();
    gesture.send(next, sent, holds(before, drag.stored) ? latestWrite.current : pressWrite);
    const after = gesture.read();
    drag.sent = next;
    // A refused write stores nothing.
    drag.stored = replaceWhere(drag.stored, after, (key) => next[key] !== sent[key] && after[key] !== before[key]);
}

/** The held value where the store still holds what the drag wrote; a value changed elsewhere since is left. */
function restoredValues<Values extends DragValues, Write>({ gesture, sent, stored }: Drag<Values, Write>): Values {
    const current = gesture.read();
    return replaceWhere(sent, gesture.held, (key) => current[key] === stored[key]);
}

function follow<Values extends DragValues, Write>(drag: Drag<Values, Write>, event: PointerEvent<HTMLElement>): void {
    send(drag, drag.gesture.valuesAt(event.clientX - drag.pointerX, drag.pointerY - event.clientY));
}

/** Captures the pointer on the picture and notes where the drag starts from. */
function beginDrag<Values extends DragValues, Write>(
    event: PointerEvent<HTMLElement>,
    gesture: PictureGesture<Values, Write>,
    writers: DragWriters<Write>,
    { onEscape, onLeave }: { onEscape: () => void; onLeave: () => void }
): Drag<Values, Write> {
    const target = event.currentTarget;
    const pointerId = event.pointerId;
    target.setPointerCapture(pointerId);
    const stopEscapeWatch = watchDragEscape(() => {
        onEscape();
        target.releasePointerCapture(pointerId);
    });
    const stopLeaveWatch = watchPageLeave(() => {
        onLeave();
        target.releasePointerCapture(pointerId);
    });
    const stopWatching = (): void => {
        stopEscapeWatch();
        stopLeaveWatch();
    };

    return {
        ...writers,
        pointerId,
        pointerX: event.clientX,
        pointerY: event.clientY,
        gesture,
        sent: gesture.held,
        stored: gesture.held,
        stopWatching,
    };
}

export function usePictureDrag<Values extends DragValues, Write>(
    begin: BeginPictureGesture<Values, Write>,
    write: Write
): PictureDragHandlers {
    const dragRef = useRef<Drag<Values, Write> | null>(null);
    const latestWriteRef = useRef(write);

    useLayoutEffect(() => {
        latestWriteRef.current = write;
    });

    /** Ends the drag, and gives it back to the caller. */
    function release(): Drag<Values, Write> | null {
        const drag = dragRef.current;
        dragRef.current = null;
        drag?.stopWatching();
        return drag;
    }

    /** Ends the drag and puts back the values it started from. */
    function cancel(): void {
        const drag = release();
        if (drag) {
            send(drag, restoredValues(drag));
        }
    }

    // A drag still live when the picture goes away ends without writing, since the device may by then belong to
    // another project. A layout effect ends it before the canvas leaves the page, so that the capture lost with
    // the canvas finds no drag to put back.
    useLayoutEffect(
        () => () => {
            dragRef.current?.stopWatching();
            dragRef.current = null;
        },
        []
    );

    function onPointerDown(event: PointerEvent<HTMLElement>): void {
        const bounds = event.currentTarget.getBoundingClientRect();
        if (event.button !== 0 || dragRef.current !== null || !(bounds.width > 0) || !(bounds.height > 0)) {
            return;
        }
        const gesture = begin(event, bounds);
        if (!gesture) {
            return;
        }
        // Focus stays where it is, and no text is selected while the pointer moves.
        event.preventDefault();

        // The drag's values are already written, so releasing it keeps them.
        const writers = { pressWrite: write, latestWrite: latestWriteRef };
        dragRef.current = beginDrag(event, gesture, writers, { onEscape: cancel, onLeave: release });
    }

    function onPointerMove(event: PointerEvent<HTMLElement>): void {
        const drag = dragRef.current;
        if (drag?.pointerId === event.pointerId) {
            follow(drag, event);
        }
    }

    function onPointerUp(event: PointerEvent<HTMLElement>): void {
        const drag = dragRef.current;
        if (drag?.pointerId === event.pointerId) {
            follow(drag, event);
            release();
        }
    }

    // After a release the browser reports the capture as lost too, when there is no drag left to cancel.
    function onPointerAbort(event: PointerEvent<HTMLElement>): void {
        if (dragRef.current?.pointerId === event.pointerId) {
            cancel();
        }
    }

    return {
        onPointerDown,
        onPointerMove,
        onPointerUp,
        onPointerCancel: onPointerAbort,
        onLostPointerCapture: onPointerAbort,
    };
}
