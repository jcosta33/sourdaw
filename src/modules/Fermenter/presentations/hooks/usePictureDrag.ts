/**
 * The life of a drag on one of the panel's pictures: capture, moves, release, and putting things back on Escape
 * or a lost pointer. What a drag changes is the caller's.
 */
import { type PointerEvent, useLayoutEffect, useRef } from 'react';

import { watchDragEscape } from './watchDragEscape';

export type PicturePointer = { clientX: number; clientY: number };

export type PicturePress = PicturePointer & { left: number; top: number; width: number; height: number };

export type PictureDragMoves = {
    moveTo: (pointer: PicturePointer) => void;
    /** Puts back what the drag started from. */
    cancel: () => void;
};

export type PictureDragHandlers = {
    onPointerDown: (event: PointerEvent<HTMLElement>) => void;
    onPointerMove: (event: PointerEvent<HTMLElement>) => void;
    onPointerUp: (event: PointerEvent<HTMLElement>) => void;
    onPointerCancel: (event: PointerEvent<HTMLElement>) => void;
    onLostPointerCapture: (event: PointerEvent<HTMLElement>) => void;
};

type Drag = {
    pointerId: number;
    press: PicturePointer;
    /** A press alone changes nothing. */
    moved: boolean;
    moves: PictureDragMoves;
    stopWatching: () => void;
};

function follow(drag: Drag, { clientX, clientY }: PicturePointer): void {
    drag.moved ||= clientX !== drag.press.clientX || clientY !== drag.press.clientY;
    if (drag.moved) {
        drag.moves.moveTo({ clientX, clientY });
    }
}

/** `begin` is asked at each press, so a drag keeps the values and writers it started with. */
export function usePictureDrag(begin: (press: PicturePress) => PictureDragMoves | null): PictureDragHandlers {
    const dragRef = useRef<Drag | null>(null);

    /** Ends the drag, and gives it back to the caller. */
    function release(): Drag | null {
        const drag = dragRef.current;
        dragRef.current = null;
        drag?.stopWatching();
        return drag;
    }

    function cancel(): void {
        release()?.moves.cancel();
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
        const target = event.currentTarget;
        const { left, top, width, height } = target.getBoundingClientRect();
        if (event.button !== 0 || dragRef.current !== null || !(width > 0) || !(height > 0)) {
            return;
        }
        const { pointerId, clientX, clientY } = event;
        const moves = begin({ clientX, clientY, left, top, width, height });
        if (!moves) {
            return;
        }
        // Focus stays where it is, and no text is selected while the pointer moves.
        event.preventDefault();

        target.setPointerCapture(pointerId);
        const stopWatching = watchDragEscape(() => {
            cancel();
            target.releasePointerCapture(pointerId);
        });
        dragRef.current = { pointerId, press: { clientX, clientY }, moved: false, moves, stopWatching };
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
