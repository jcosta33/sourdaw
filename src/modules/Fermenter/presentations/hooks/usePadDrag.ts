/**
 * The pointer's drag on a two-axis pad. A press on the dot takes hold of it where it stands; a press elsewhere
 * moves it there. Escape, a cancelled pointer, a lost capture and unmounting all end the drag as cancelled. The
 * window losing focus or the page being hidden ends it as released, keeping the place reached.
 */
import { type PointerEvent, useRef } from 'react';

import { useHeldPadDrag } from './useHeldPadDrag';

/** Half the drawn dot (`size-3.5`): a press this close to its centre takes hold of it. */
const DOT_RADIUS_PX = 7;

/** A held dot: the pair it held when pressed, and where on the pad the pointer took it. */
type Grab = { x: number; y: number; pointerX: number; pointerY: number };

type PadDragOptions = {
    xValue: number;
    yValue: number;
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
    isDragging: () => boolean;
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
    onGestureStart,
    onPointerChange,
    onGestureEnd,
    onGestureCancel,
}: PadDragOptions): PadDrag {
    const drag = useHeldPadDrag(onGestureCancel, onGestureEnd);
    const lastPairRef = useRef<{ x: number; y: number } | null>(null);
    const grabRef = useRef<Grab | null>(null);

    function updateFromPointer(event: PointerEvent<HTMLDivElement>): void {
        const grab = grabRef.current;
        const pair = pointerPair(event, grab);
        if (!pair) {
            return;
        }
        // A press on the dot takes hold where it stands; it has not moved until a sample leaves the press point.
        if (lastPairRef.current === null && grab && pair.x === grab.x && pair.y === grab.y) {
            return;
        }
        if (lastPairRef.current?.x === pair.x && lastPairRef.current.y === pair.y) {
            return;
        }
        if (!onPointerChange(pair.x, pair.y)) {
            drag.cancel();
            return;
        }
        lastPairRef.current = pair;
    }

    function onPointerDown(event: PointerEvent<HTMLDivElement>): void {
        if (event.button !== 0 || drag.isDragging() || !onGestureStart()) {
            return;
        }
        // Focus stays where it is: a field with typed text would save on losing it, which ends this drag.
        event.preventDefault();
        lastPairRef.current = null;
        grabRef.current = grabDot(event, xValue, yValue);
        drag.begin(event.currentTarget, event.pointerId);
        updateFromPointer(event);
    }

    function onPointerMove(event: PointerEvent<HTMLDivElement>): void {
        if (drag.holds(event.pointerId)) {
            updateFromPointer(event);
        }
    }

    function onPointerUp(event: PointerEvent<HTMLDivElement>): void {
        if (!drag.holds(event.pointerId)) {
            return;
        }
        updateFromPointer(event);
        if (!drag.isDragging()) {
            return;
        }
        drag.end();
        onGestureEnd();
    }

    function onPointerAbort(event: PointerEvent<HTMLDivElement>): void {
        if (drag.holds(event.pointerId)) {
            drag.cancel();
        }
    }

    return {
        isDragging: drag.isDragging,
        handlers: {
            onPointerDown,
            onPointerMove,
            onPointerUp,
            onPointerCancel: onPointerAbort,
            onLostPointerCapture: onPointerAbort,
        },
    };
}
