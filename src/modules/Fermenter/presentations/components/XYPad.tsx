import { type ReactElement, useEffect, useId, useRef, useState } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';
import { beginDragGesture, isPlainEscapePress } from '#/utils/UI/activeDragGesture';

import { formatPercent } from './knobValueText';

type XYPadProps = {
    /** Accessible name of the pad. */
    name: string;
    /** Tells a screen reader which other controls set the same values. */
    description: string;
    xValue: number;
    yValue: number;
    xLabel?: string;
    yLabel?: string;
    /** Starts a drag; `false` refuses it. */
    onGestureStart: () => boolean;
    /** Previews one pointer sample; `false` ends the drag. */
    onPointerChange: (x: number, y: number) => boolean;
    /** Writes a released drag; its owner reports a failure. */
    onGestureEnd: () => void;
    onGestureCancel: () => void;
};

const GRID_LINES = ['25%', '50%', '75%'];
// The shadow is the ground's own colour, so the patch fades out over the dot's halo instead of cutting it square.
// It stops short of the pad's recess, which it would otherwise paint out next to each label.
const LABEL_CLASS =
    'absolute bg-screen shadow-[0_0_4px_3px] shadow-(color:--color-screen) text-[11px] leading-[14px] text-screen-label';

/** Half the drawn dot (`size-3.5`): a press this close to its centre takes hold of it. */
const DOT_RADIUS_PX = 7;

/** A held dot: the pair it held when pressed, and where on the pad the pointer took it. */
type Grab = { x: number; y: number; pointerX: number; pointerY: number };

/** The pointer's place on the pad, in pixels from its top left corner. */
function padPoint(event: React.PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const coordinates = [event.clientX, event.clientY, rect.width, rect.height, rect.left, rect.top];
    if (!coordinates.every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) {
        return null;
    }
    return { x: event.clientX - rect.left, y: event.clientY - rect.top, width: rect.width, height: rect.height };
}

function grabDot(event: React.PointerEvent<HTMLDivElement>, x: number, y: number): Grab | null {
    const point = padPoint(event);
    if (!point || Math.hypot(point.x - x * point.width, point.y - (1 - y) * point.height) > DOT_RADIUS_PX) {
        return null;
    }
    return { x, y, pointerX: point.x, pointerY: point.y };
}

function pointerPair(event: React.PointerEvent<HTMLDivElement>, grab: Grab | null): { x: number; y: number } | null {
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

/**
 * Marks a drag as live, so no other surface takes its Escape, and takes that press for the drag.
 * Returns the end of both.
 */
function watchDragEscape(cancel: () => void): () => void {
    const releaseMarker = beginDragGesture();

    function cancelOnEscape(event: KeyboardEvent): void {
        if (!isPlainEscapePress(event)) {
            return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        cancel();
    }

    window.addEventListener('keydown', cancelOnEscape, true);
    return () => {
        window.removeEventListener('keydown', cancelOnEscape, true);
        releaseMarker();
    };
}

type PadPair = { x: number; y: number };

/** Long enough for polite speech to have taken the text; then reading on does not meet the values twice. */
const RELEASE_SPOKEN_MS = 1000;

/**
 * The pair the pad's last gesture released, which is all it says aloud: a value set any other way is said by
 * whatever set it. It is held only until it has been said, and not at all once the values have left it.
 */
function useReleasedPair(xValue: number, yValue: number) {
    const [released, setReleased] = useState<PadPair | null>(null);
    if (released !== null && (released.x !== xValue || released.y !== yValue)) {
        setReleased(null);
    }

    useEffect(() => {
        if (released === null) {
            return undefined;
        }
        const timer = setTimeout(() => setReleased(null), RELEASE_SPOKEN_MS);
        return () => clearTimeout(timer);
    }, [released]);

    return [released, setReleased] as const;
}

export const XYPad = ({
    name,
    description,
    xValue,
    yValue,
    xLabel = 'X',
    yLabel = 'Y',
    onGestureStart,
    onPointerChange,
    onGestureEnd,
    onGestureCancel,
}: XYPadProps): ReactElement => {
    const descriptionId = useId();
    const draggingRef = useRef<number | null>(null);
    const lastPairRef = useRef<{ x: number; y: number } | null>(null);
    const grabRef = useRef<Grab | null>(null);
    const [released, setReleased] = useReleasedPair(xValue, yValue);
    // Where this drag has put the values, once it has moved them.
    const movedRef = useRef<PadPair | null>(null);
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
        endDrag();
        cancelRef.current();
    }

    function updateFromPointer(event: React.PointerEvent<HTMLDivElement>): void {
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
        if (movedRef.current !== null || pair.x !== xValue || pair.y !== yValue) {
            movedRef.current = pair;
        }
    }

    function startGesture(event: React.PointerEvent<HTMLDivElement>): void {
        if (event.button !== 0 || draggingRef.current !== null || !onGestureStart()) {
            return;
        }
        // Focus stays where it is: a field with typed text would save on losing it, which ends this drag.
        event.preventDefault();
        lastPairRef.current = null;
        movedRef.current = null;
        grabRef.current = grabDot(event, xValue, yValue);
        draggingRef.current = event.pointerId;
        const pad = event.currentTarget;
        const pointerId = event.pointerId;
        pad.setPointerCapture(pointerId);
        stopEscapeWatchRef.current = watchDragEscape(() => {
            cancelGesture();
            pad.releasePointerCapture(pointerId);
        });
        // Nothing is said while a drag is live, so that a drag is spoken once.
        setReleased(null);
        updateFromPointer(event);
    }

    function trackGesture(event: React.PointerEvent<HTMLDivElement>): void {
        if (draggingRef.current === event.pointerId) {
            updateFromPointer(event);
        }
    }

    function finishGesture(event: React.PointerEvent<HTMLDivElement>): void {
        if (draggingRef.current !== event.pointerId) {
            return;
        }
        updateFromPointer(event);
        if (draggingRef.current === null) {
            return;
        }
        endDrag();
        if (movedRef.current !== null) {
            setReleased(movedRef.current);
        }
        onGestureEnd();
    }

    function abortGesture(event: React.PointerEvent<HTMLDivElement>): void {
        if (draggingRef.current === event.pointerId) {
            cancelGesture();
        }
    }

    const values = `${xLabel} ${formatPercent(xValue)}, ${yLabel} ${formatPercent(yValue)}`;
    // A released pair is the values themselves: it is dropped once they differ.
    const spoken = released === null ? '' : values;
    const puckLeft = `${xValue * 100}%`;
    const puckTop = `${(1 - yValue) * 100}%`;

    return (
        <div
            role="group"
            aria-label={name}
            aria-describedby={descriptionId}
            className={cn(
                'daw-screen relative h-[150px] w-full shrink-0 select-none overflow-clip rounded-[3px]',
                FORCED_EDGE_CLASS_NAME
            )}
            style={{ cursor: 'crosshair', touchAction: 'none' }}
            onPointerDown={startGesture}
            onPointerMove={trackGesture}
            onPointerUp={finishGesture}
            onPointerCancel={abortGesture}
            onLostPointerCapture={abortGesture}
        >
            {/* Clipped, so that nothing drawn covers the line round the display. */}
            <div aria-hidden="true" className="absolute inset-0 [clip-path:inset(1px)]">
                {GRID_LINES.map((offset) => (
                    <div
                        key={`column-${offset}`}
                        data-pad-grid="column"
                        className="absolute inset-y-0 -ml-px w-px bg-screen-grid forced-colors:bg-[GrayText]"
                        style={{ left: offset }}
                    />
                ))}
                {GRID_LINES.map((offset) => (
                    <div
                        key={`row-${offset}`}
                        data-pad-grid="row"
                        className="absolute inset-x-0 -mt-px h-px bg-screen-grid forced-colors:bg-[GrayText]"
                        style={{ top: offset }}
                    />
                ))}
                <div
                    data-pad-crosshair="x"
                    className="absolute inset-y-0 w-px bg-accent-lavender/30 forced-colors:bg-[CanvasText]"
                    style={{ left: puckLeft }}
                />
                <div
                    data-pad-crosshair="y"
                    className="absolute inset-x-0 h-px bg-accent-lavender/30 forced-colors:bg-[CanvasText]"
                    style={{ top: puckTop }}
                />
                {/* The dot comes in two layers: its halo under the labels, so they stay readable through it, and
                    the dot itself over them, so it can be found wherever it stands. The halo's box is 1px
                    inside the dot's, so that it reaches under the dot's soft edge and leaves no dark seam. */}
                <div
                    data-pad-halo
                    className="absolute -mt-[6px] -ml-[6px] size-3 rounded-full shadow-[0_0_16px_4px] shadow-accent-lavender/35 [:root.light_&]:shadow-none"
                    style={{ left: puckLeft, top: puckTop }}
                />
                <span className={`${LABEL_CLASS} top-[7px] left-2.5`}>{yLabel}</span>
                <span className={`${LABEL_CLASS} right-2.5 bottom-[7px]`}>{xLabel}</span>
                <div
                    data-pad-puck
                    className="absolute -mt-[7px] -ml-[7px] size-3.5 rounded-full bg-accent-lavender forced-colors:bg-[CanvasText]"
                    style={{ left: puckLeft, top: puckTop }}
                />
            </div>
            <span id={descriptionId} hidden>
                {description}
            </span>
            {/* The values as they stand, for a screen reader that reads through the pad. */}
            <span className="sr-only">{values}</span>
            {/* One text node, read whole: what the pad's own release says. */}
            <span className="sr-only" aria-live="polite" aria-atomic="true">
                {spoken}
            </span>
        </div>
    );
};
