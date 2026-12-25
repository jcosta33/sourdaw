import { type PointerEvent, useEffect, useRef } from 'react';

import { CURVE_MAX_DB, CURVE_MIN_DB, CURVE_SIZE, curveX } from '../helpers/glutenTransferCurve';

type ThresholdChange = (value: number, isTransient: boolean) => void;

type ThresholdDrag = {
    pointerId: number;
    startX: number;
    startY: number;
    /** A finger is down and has not yet shown it is dragging rather than scrolling, so nothing is written. */
    awaitsSideways: boolean;
    /** The threshold before the press, which an abandoned drag puts back. */
    threshold: number;
    /** The level the line has at `startX`, which the drag moves it from. */
    anchor: number;
    /** The last level previewed, or null while the drag has previewed none. */
    previewed: number | null;
    change: ThresholdChange;
};

/** How far either side of the threshold line a press takes hold of it, in screen pixels. */
const LINE_REACH_PX = 12;
/** How far a finger may drift, in screen pixels, before its movement says which way it is going. */
const TOUCH_SLOP_PX = 8;
const RANGE_DB = CURVE_MAX_DB - CURVE_MIN_DB;

function isOnThresholdLine(event: PointerEvent<SVGSVGElement>, threshold: number): boolean {
    const rect = event.currentTarget.getBoundingClientRect();
    const lineX = rect.left + (curveX(threshold) / CURVE_SIZE) * rect.width;
    return Math.abs(event.clientX - lineX) <= LINE_REACH_PX;
}

function clampToCurve(level: number): number {
    return Math.max(CURVE_MIN_DB, Math.min(CURVE_MAX_DB, level));
}

/** The level of the input axis under the pointer. */
function levelUnderPointer(event: PointerEvent<SVGSVGElement>): number {
    const rect = event.currentTarget.getBoundingClientRect();
    return clampToCurve(CURVE_MIN_DB + ((event.clientX - rect.left) / rect.width) * RANGE_DB);
}

function isSideways(event: PointerEvent<SVGSVGElement>, drag: ThresholdDrag): boolean {
    const across = Math.abs(event.clientX - drag.startX);
    return across >= TOUCH_SLOP_PX && across > Math.abs(event.clientY - drag.startY);
}

/** A finger lifted about where it came down, which unlike a swipe does ask for the pressed level. */
function isTap(event: PointerEvent<SVGSVGElement>, drag: ThresholdDrag): boolean {
    return drag.awaitsSideways && Math.abs(event.clientY - drag.startY) < TOUCH_SLOP_PX;
}

function preview(drag: ThresholdDrag, level: number): void {
    if (level === (drag.previewed ?? drag.threshold)) {
        return;
    }
    drag.previewed = level;
    drag.change(level, true);
}

function putBack(drag: ThresholdDrag): void {
    if (drag.previewed !== null && drag.previewed !== drag.threshold) {
        drag.change(drag.threshold, true);
    }
}

/**
 * Moving the threshold by pointer on the curve, sideways only. A press on the line takes hold of it; a
 * press elsewhere brings the line under the pointer first. `onThresholdChange` follows `RotaryKnob`'s
 * contract: transient while the pointer moves, then one settled value, so a press and its drag are one
 * undo entry. A drag that is cancelled, or whose curve goes away, puts the old value back.
 */
export function useThresholdDrag(threshold: number, onThresholdChange: ThresholdChange | undefined) {
    const dragRef = useRef<ThresholdDrag | null>(null);

    // A panel closed mid-drag sends no pointer event, and the engine would keep a value the song does not have.
    useEffect(
        () => () => {
            if (dragRef.current) {
                putBack(dragRef.current);
                dragRef.current = null;
            }
        },
        []
    );

    function onPointerDown(event: PointerEvent<SVGSVGElement>): void {
        const { width } = event.currentTarget.getBoundingClientRect();
        if (!onThresholdChange || dragRef.current || event.button !== 0 || width <= 0) {
            return;
        }

        const anchor = isOnThresholdLine(event, threshold) ? threshold : levelUnderPointer(event);
        const { pointerId, clientX: startX, clientY: startY } = event;
        const awaitsSideways = event.pointerType === 'touch';
        const press = { pointerId, startX, startY, awaitsSideways, threshold, anchor };
        dragRef.current = { ...press, previewed: null, change: onThresholdChange };
        event.currentTarget.setPointerCapture(pointerId);
        event.currentTarget.style.cursor = 'ew-resize';
        if (!awaitsSideways) {
            preview(dragRef.current, anchor);
        }
    }

    function onPointerMove(event: PointerEvent<SVGSVGElement>): void {
        if (!onThresholdChange) {
            return;
        }
        const active = dragRef.current;
        if (!active) {
            event.currentTarget.style.cursor = isOnThresholdLine(event, threshold) ? 'ew-resize' : 'grab';
            return;
        }

        const { width } = event.currentTarget.getBoundingClientRect();
        if (active.pointerId !== event.pointerId || width <= 0) {
            return;
        }
        if (active.awaitsSideways && !isSideways(event, active)) {
            return;
        }
        active.awaitsSideways = false;
        preview(active, clampToCurve(active.anchor + ((event.clientX - active.startX) / width) * RANGE_DB));
    }

    function endDrag(event: PointerEvent<SVGSVGElement>): void {
        const active = dragRef.current;
        if (!active || active.pointerId !== event.pointerId) {
            return;
        }
        if (event.type === 'pointerup' && isTap(event, active)) {
            preview(active, active.anchor);
        }
        const settled = active.previewed ?? active.threshold;
        dragRef.current = null;
        event.currentTarget.style.cursor = isOnThresholdLine(event, settled) ? 'ew-resize' : 'grab';
        if (event.type !== 'pointerup') {
            putBack(active);
        } else if (settled !== active.threshold) {
            active.change(settled, false);
        }
    }

    return {
        onPointerDown,
        onPointerMove,
        onPointerUp: endDrag,
        onPointerCancel: endDrag,
        onLostPointerCapture: endDrag,
    };
}
