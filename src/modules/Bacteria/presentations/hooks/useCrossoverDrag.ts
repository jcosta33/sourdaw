import { type PointerEvent, useEffect, useRef, useState } from 'react';

import { MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { cornerAt, cornerTakenBy, frequencyAtY, frequencyY } from '../helpers/signalPathCrossover';

type Drag = {
    pointerId: number;
    pressY: number;
    /** The corners as they stood at the press, which the travel is measured from. */
    start: readonly number[];
    /** The corner that moves, known once the pointer has a direction. */
    taken: number | null;
    cancel: () => void;
};

/** How far the pointer goes before it says which way, and so which of two corners it takes. */
const PICK_TRAVEL_PX = 3;

/** Which pointer holds one of a path's handles: while one does, another takes none of them. */
export type HandleHold = {
    take: (pointerId: number) => boolean;
    release: () => void;
};

function createHandleHold(): HandleHold {
    let holder: number | null = null;
    return {
        take: (pointerId) => {
            if (holder !== null) {
                return false;
            }
            holder = pointerId;
            return true;
        },
        release: () => {
            holder = null;
        },
    };
}

/** The same object on every render, so that a redraw during a drag never gives the drag up. */
export function useHeldHandle(): HandleHold {
    const [hold] = useState(createHandleHold);
    return hold;
}

/** Gives a drag up. One that has not moved a corner has nothing to take back. */
function cancelDrag(dragRef: { current: Drag | null }, hold: HandleHold): void {
    const held = dragRef.current;
    if (!held) {
        return;
    }
    dragRef.current = null;
    hold.release();
    if (held.taken !== null) {
        held.cancel();
    }
}

export type CrossoverMoveActions = {
    onChange: (index: number, frequency: number) => void;
    /** A move is finished: a released drag or a key step. */
    onCommit: () => void;
    /** A drag was given up: Escape, a lost pointer, or the handle going away. */
    onCancel: () => void;
};

type CrossoverDragOptions = CrossoverMoveActions & {
    index: number;
    /** The corners on screen. */
    corners: readonly number[];
    /** Shared by the handles of one path. */
    hold: HandleHold;
};

/** The pointer handlers of one upright crossover handle. */
export function useCrossoverDrag({ index, corners, hold, onChange, onCommit, onCancel }: CrossoverDragOptions) {
    const dragRef = useRef<Drag | null>(null);

    useEffect(() => {
        const cancelOnEscape = (event: KeyboardEvent): void => {
            if (event.key === 'Escape' && dragRef.current) {
                event.preventDefault();
                event.stopPropagation();
                cancelDrag(dragRef, hold);
            }
        };
        window.addEventListener('keydown', cancelOnEscape, true);
        return () => {
            window.removeEventListener('keydown', cancelOnEscape, true);
            cancelDrag(dragRef, hold);
        };
    }, [hold]);

    const grab = (event: PointerEvent<HTMLDivElement>): void => {
        if (event.button !== 0 || !hold.take(event.pointerId)) {
            return;
        }
        dragRef.current = {
            pointerId: event.pointerId,
            pressY: event.clientY,
            start: corners,
            taken: null,
            cancel: onCancel,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
    };

    const move = (event: PointerEvent<HTMLDivElement>): void => {
        const held = dragRef.current;
        if (held?.pointerId !== event.pointerId) {
            return;
        }
        const travel = event.clientY - held.pressY;
        if (held.taken === null && Math.abs(travel) < PICK_TRAVEL_PX) {
            return;
        }
        // Frequency rises down the screen.
        held.taken ??= cornerTakenBy(held.start, index, travel);
        const pressed = held.start[held.taken] ?? MIN_AUDIBLE_FREQ_HZ;
        // Back at the press the corner is exactly what it was, which the pixel round trip would not give.
        let next = pressed;
        if (travel !== 0) {
            next = cornerAt(held.start, held.taken, frequencyAtY(frequencyY(pressed) + travel));
        }
        onChange(held.taken, next);
    };

    const release = (event: PointerEvent<HTMLDivElement>): void => {
        const held = dragRef.current;
        if (held?.pointerId !== event.pointerId) {
            return;
        }
        dragRef.current = null;
        hold.release();
        if (held.taken !== null) {
            onCommit();
        }
    };

    const abandon = (event: PointerEvent<HTMLDivElement>): void => {
        if (dragRef.current?.pointerId === event.pointerId) {
            cancelDrag(dragRef, hold);
        }
    };

    return {
        onPointerDown: grab,
        onPointerMove: move,
        onPointerUp: release,
        onPointerCancel: abandon,
        // A release has already ended the drag, so only a capture taken away mid-drag cancels here.
        onLostPointerCapture: abandon,
    };
}
