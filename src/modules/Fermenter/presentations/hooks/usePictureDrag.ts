/**
 * The life of a drag on a tab's picture: it starts from the values held at the press, so a press alone moves
 * nothing, and Escape, a cancelled or lost pointer and the picture going away end it. Those put the held values
 * back, save the picture going away. The window losing focus or the page being hidden ends it too, keeping the
 * values reached. What a press takes and what a movement means are the picture's own.
 */
import { type PointerEvent, useLayoutEffect, useRef } from 'react';

import { watchDragEscape } from './watchDragEscape';
import { watchPageLeave } from './watchPageLeave';

export type PictureGesture<Values> = {
    held: Values;
    /** The values with the pointer this far from the press, in CSS pixels; `up` counts upwards. */
    valuesAt: (across: number, up: number) => Values;
    /** Writes what differs between the two. It keeps to the device the drag started on. */
    send: (next: Values, sent: Values) => void;
};

/** Takes a press, or answers `null` where the press is on nothing that can be dragged. */
export type BeginPictureGesture<Values> = (
    event: PointerEvent<HTMLElement>,
    bounds: DOMRect
) => PictureGesture<Values> | null;

type Drag<Values> = {
    pointerId: number;
    pointerX: number;
    pointerY: number;
    gesture: PictureGesture<Values>;
    sent: Values;
    stopWatching: () => void;
};

export type PictureDragHandlers = {
    onPointerDown: (event: PointerEvent<HTMLElement>) => void;
    onPointerMove: (event: PointerEvent<HTMLElement>) => void;
    onPointerUp: (event: PointerEvent<HTMLElement>) => void;
    onPointerCancel: (event: PointerEvent<HTMLElement>) => void;
    onLostPointerCapture: (event: PointerEvent<HTMLElement>) => void;
};

function send<Values>(drag: Drag<Values>, next: Values): void {
    drag.gesture.send(next, drag.sent);
    drag.sent = next;
}

function follow<Values>(drag: Drag<Values>, event: PointerEvent<HTMLElement>): void {
    send(drag, drag.gesture.valuesAt(event.clientX - drag.pointerX, drag.pointerY - event.clientY));
}

/** Captures the pointer on the picture and notes where the drag starts from. */
function beginDrag<Values>(
    event: PointerEvent<HTMLElement>,
    gesture: PictureGesture<Values>,
    onEscape: () => void,
    onLeave: () => void
): Drag<Values> {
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
        pointerId,
        pointerX: event.clientX,
        pointerY: event.clientY,
        gesture,
        sent: gesture.held,
        stopWatching,
    };
}

export function usePictureDrag<Values>(begin: BeginPictureGesture<Values>): PictureDragHandlers {
    const dragRef = useRef<Drag<Values> | null>(null);

    /** Ends the drag, and gives it back to the caller. */
    function release(): Drag<Values> | null {
        const drag = dragRef.current;
        dragRef.current = null;
        drag?.stopWatching();
        return drag;
    }

    /** Ends the drag and puts back the values it started from. */
    function cancel(): void {
        const drag = release();
        if (drag) {
            send(drag, drag.gesture.held);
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
        dragRef.current = beginDrag(event, gesture, cancel, release);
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
