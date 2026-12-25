/**
 * Dragging on the filter picture: across is the cutoff, up and down the resonance, both counted from the values
 * held at the press, so a press alone moves nothing.
 */
import { type PointerEvent, type RefObject, useLayoutEffect, useRef } from 'react';

import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { type ReadPatchValue } from './readPatchValue';
import { watchDragEscape } from './watchDragEscape';

const MIN_RESONANCE = 0.5;
const MAX_RESONANCE = 20;
/** How far the resonance moves over the picture's whole height. */
const RESONANCE_PER_HEIGHT = 20;

type Values = { cutoff: number; resonance: number };

type Writers = {
    onCutoffChange: (cutoff: number) => void;
    onResonanceChange: (resonance: number) => void;
};

type FilterDragOptions = Values &
    Writers & {
        readPatchValue: ReadPatchValue;
    };

type Drag = {
    pointerId: number;
    pointerX: number;
    pointerY: number;
    width: number;
    height: number;
    held: Values;
    sent: Values;
    /** What the store held right after the drag last wrote each value: a write can be bounded. */
    stored: Values;
    /** The writers and reader as they were at the press, so a drag stays with the device it started on. */
    write: Writers & Pick<FilterDragOptions, 'readPatchValue'>;
    /** The writers of the last render, which a moved track leaves as the only ones accepted. */
    latest: RefObject<Writers>;
    stopWatching: () => void;
};

type FilterDragHandlers = {
    onPointerDown: (event: PointerEvent<HTMLElement>) => void;
    onPointerMove: (event: PointerEvent<HTMLElement>) => void;
    onPointerUp: (event: PointerEvent<HTMLElement>) => void;
    onPointerCancel: (event: PointerEvent<HTMLElement>) => void;
    onLostPointerCapture: (event: PointerEvent<HTMLElement>) => void;
};

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** An axis the pointer has not moved along keeps the held value exactly. */
function draggedValues(drag: Drag, event: PointerEvent<HTMLElement>): Values {
    const across = (event.clientX - drag.pointerX) / drag.width;
    const up = (drag.pointerY - event.clientY) / drag.height;
    let { cutoff, resonance } = drag.held;

    if (across !== 0) {
        const moved = cutoff * (MAX_AUDIBLE_FREQ_HZ / MIN_AUDIBLE_FREQ_HZ) ** across;
        cutoff = Math.round(clamp(moved, MIN_AUDIBLE_FREQ_HZ, MAX_AUDIBLE_FREQ_HZ));
    }
    if (up !== 0) {
        const moved = clamp(resonance + up * RESONANCE_PER_HEIGHT, MIN_RESONANCE, MAX_RESONANCE);
        resonance = Math.round(moved * 10) / 10;
    }

    return { cutoff, resonance };
}

/**
 * The latest writers while the store holds what the drag last stored, which a moved track leaves so. Otherwise
 * those of the press, which the panel refuses once the device under the drag is another.
 * A write refused while the track moves ends the drag's writing until release.
 */
function writersFor({ stored, write, latest }: Drag): Writers {
    const untouched =
        write.readPatchValue('filterCutoff') === stored.cutoff &&
        write.readPatchValue('filterResonance') === stored.resonance;

    return untouched ? latest.current : write;
}

/** Writes one value and gives what the drag has stored after it: a refused write stores nothing. */
function writeAndReadBack(write: () => void, read: () => number, stored: number): number {
    const before = read();
    write();
    const after = read();

    return after === before ? stored : after;
}

function send(drag: Drag, next: Values): void {
    const writers = writersFor(drag);
    const { readPatchValue } = drag.write;

    if (next.cutoff !== drag.sent.cutoff) {
        const cutoff = writeAndReadBack(
            () => writers.onCutoffChange(next.cutoff),
            () => readPatchValue('filterCutoff'),
            drag.stored.cutoff
        );
        drag.stored = { ...drag.stored, cutoff };
    }
    if (next.resonance !== drag.sent.resonance) {
        const resonance = writeAndReadBack(
            () => writers.onResonanceChange(next.resonance),
            () => readPatchValue('filterResonance'),
            drag.stored.resonance
        );
        drag.stored = { ...drag.stored, resonance };
    }
    drag.sent = next;
}

/** The held value where the store still holds what the drag wrote; a value changed elsewhere since is left. */
function restoredValues({ held, sent, stored, write }: Drag): Values {
    const cutoffIsOurs = write.readPatchValue('filterCutoff') === stored.cutoff;
    const resonanceIsOurs = write.readPatchValue('filterResonance') === stored.resonance;

    return {
        cutoff: cutoffIsOurs ? held.cutoff : sent.cutoff,
        resonance: resonanceIsOurs ? held.resonance : sent.resonance,
    };
}

type DragStart = {
    /** The picture's size at the press. */
    bounds: DOMRect;
    held: Values;
    write: Drag['write'];
    latest: Drag['latest'];
    onEscape: () => void;
};

/** Captures the pointer on the picture and notes where the drag starts from. */
function beginDrag(event: PointerEvent<HTMLElement>, { bounds, held, write, latest, onEscape }: DragStart): Drag {
    const { width, height } = bounds;
    const target = event.currentTarget;
    const pointerId = event.pointerId;
    target.setPointerCapture(pointerId);
    const stopWatching = watchDragEscape(() => {
        onEscape();
        target.releasePointerCapture(pointerId);
    });

    return {
        pointerId,
        pointerX: event.clientX,
        pointerY: event.clientY,
        width,
        height,
        held,
        sent: held,
        stored: held,
        write,
        latest,
        stopWatching,
    };
}

export function useFilterDrag({
    cutoff,
    resonance,
    onCutoffChange,
    onResonanceChange,
    readPatchValue,
}: FilterDragOptions): FilterDragHandlers {
    const dragRef = useRef<Drag | null>(null);
    const latestRef = useRef<Writers>({ onCutoffChange, onResonanceChange });

    useLayoutEffect(() => {
        latestRef.current = { onCutoffChange, onResonanceChange };
    });

    /** Ends the drag, and gives it back to the caller. */
    function release(): Drag | null {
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
        // Focus stays where it is, and no text is selected while the pointer moves.
        event.preventDefault();

        const write = { onCutoffChange, onResonanceChange, readPatchValue };
        const held = { cutoff, resonance };
        dragRef.current = beginDrag(event, { bounds, held, write, latest: latestRef, onEscape: cancel });
    }

    function onPointerMove(event: PointerEvent<HTMLElement>): void {
        const drag = dragRef.current;
        if (drag?.pointerId === event.pointerId) {
            send(drag, draggedValues(drag, event));
        }
    }

    function onPointerUp(event: PointerEvent<HTMLElement>): void {
        const drag = dragRef.current;
        if (drag?.pointerId === event.pointerId) {
            send(drag, draggedValues(drag, event));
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
