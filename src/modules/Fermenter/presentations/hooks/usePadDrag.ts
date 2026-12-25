/**
 * The pointer's drag on a two-axis pad. A press on the dot takes hold of it where it stands; a press elsewhere
 * moves it there. Escape, a cancelled pointer, a lost capture and unmounting all end the drag as cancelled.
 */
import { type PointerEvent, useEffect, useRef, useState } from 'react';

import { watchDragEscape } from './watchDragEscape';

/** Half the drawn dot (`size-3.5`): a press this close to its centre takes hold of it. */
const DOT_RADIUS_PX = 7;

/** A held dot: the pair it held when pressed, and where on the pad the pointer took it. */
type Grab = { x: number; y: number; pointerX: number; pointerY: number };

type PadDragOptions = {
    xValue: number;
    yValue: number;
    /** What the pad's live region says now. */
    spoken: string;
    /** Starts a drag; `false` refuses it. */
    onGestureStart: () => boolean;
    /** Takes one pointer sample; `false` ends the drag. */
    onPointerChange: (x: number, y: number) => boolean;
    onGestureEnd: () => void;
    onGestureCancel: () => void;
};

type PadDragHandlers = {
    onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
    onPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
    onPointerUp: (event: PointerEvent<HTMLDivElement>) => void;
    onPointerCancel: (event: PointerEvent<HTMLDivElement>) => void;
    onLostPointerCapture: (event: PointerEvent<HTMLDivElement>) => void;
};

type PadDrag = {
    /** What the live region said at the press, while a drag is live, so that a drag is spoken once. */
    heldSpoken: string | null;
    handlers: PadDragHandlers;
};

/** The pointer's place on the pad, in pixels from its top left corner. */
function padPoint(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const coordinates = [event.clientX, event.clientY, rect.width, rect.height, rect.left, rect.top];
    if (!coordinates.every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) {
        return null;
    }
    return { x: event.clientX - rect.left, y: event.clientY - rect.top, width: rect.width, height: rect.height };
}

function grabDot(event: PointerEvent<HTMLDivElement>, x: number, y: number): Grab | null {
    const point = padPoint(event);
    if (!point || Math.hypot(point.x - x * point.width, point.y - (1 - y) * point.height) > DOT_RADIUS_PX) {
        return null;
    }
    return { x, y, pointerX: point.x, pointerY: point.y };
}

function pointerPair(event: PointerEvent<HTMLDivElement>, grab: Grab | null): { x: number; y: number } | null {
    const point = padPoint(event);
    if (!point) {
        return null;
    }
    let x = point.x / point.width;
    let y = 1 - point.y / point.height;
    if (grab) {
        // Counted from the held pair, so an unmoved pointer gives back exactly that pair.
        x = grab.x + (point.x - grab.pointerX) / point.width;
        y = grab.y - (point.y - grab.pointerY) / point.height;
    }
    return { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) };
}

export function usePadDrag({
    xValue,
    yValue,
    spoken,
    onGestureStart,
    onPointerChange,
    onGestureEnd,
    onGestureCancel,
}: PadDragOptions): PadDrag {
    const draggingRef = useRef<number | null>(null);
    const lastPairRef = useRef<{ x: number; y: number } | null>(null);
    const grabRef = useRef<Grab | null>(null);
    const [heldSpoken, setHeldSpoken] = useState<string | null>(null);
    const stopEscapeWatchRef = useRef<(() => void) | null>(null);
    const cancelRef = useRef(onGestureCancel);

    useEffect(() => {
        cancelRef.current = onGestureCancel;
    }, [onGestureCancel]);

    useEffect(
        () => () => {
            if (draggingRef.current !== null) {
                draggingRef.current = null;
                stopEscapeWatchRef.current?.();
                cancelRef.current();
            }
        },
        []
    );

    function endDrag(): void {
        draggingRef.current = null;
        stopEscapeWatchRef.current?.();
    }

    function cancelGesture(): void {
        setHeldSpoken(null);
        endDrag();
        cancelRef.current();
    }

    function updateFromPointer(event: PointerEvent<HTMLDivElement>): void {
        const pair = pointerPair(event, grabRef.current);
        if (!pair) {
            return;
        }
        if (lastPairRef.current?.x === pair.x && lastPairRef.current.y === pair.y) {
            return;
        }
        if (!onPointerChange(pair.x, pair.y)) {
            cancelGesture();
            return;
        }
        lastPairRef.current = pair;
    }

    function onPointerDown(event: PointerEvent<HTMLDivElement>): void {
        if (event.button !== 0 || draggingRef.current !== null || !onGestureStart()) {
            return;
        }
        // Focus stays where it is: a field with typed text would save on losing it, which ends this drag.
        event.preventDefault();
        lastPairRef.current = null;
        grabRef.current = grabDot(event, xValue, yValue);
        draggingRef.current = event.pointerId;
        const pad = event.currentTarget;
        const pointerId = event.pointerId;
        pad.setPointerCapture(pointerId);
        stopEscapeWatchRef.current = watchDragEscape(() => {
            cancelGesture();
            pad.releasePointerCapture(pointerId);
        });
        setHeldSpoken(spoken);
        updateFromPointer(event);
    }

    function onPointerMove(event: PointerEvent<HTMLDivElement>): void {
        if (draggingRef.current === event.pointerId) {
            updateFromPointer(event);
        }
    }

    function onPointerUp(event: PointerEvent<HTMLDivElement>): void {
        if (draggingRef.current !== event.pointerId) {
            return;
        }
        updateFromPointer(event);
        if (draggingRef.current === null) {
            return;
        }
        endDrag();
        setHeldSpoken(null);
        onGestureEnd();
    }

    function onPointerAbort(event: PointerEvent<HTMLDivElement>): void {
        if (draggingRef.current === event.pointerId) {
            cancelGesture();
        }
    }

    return {
        heldSpoken,
        handlers: {
            onPointerDown,
            onPointerMove,
            onPointerUp,
            onPointerCancel: onPointerAbort,
            onLostPointerCapture: onPointerAbort,
        },
    };
}
