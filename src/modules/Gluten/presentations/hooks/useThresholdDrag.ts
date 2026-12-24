import { type PointerEvent, useEffect, useRef } from 'react';

import { CURVE_MAX_DB, CURVE_MIN_DB, CURVE_SIZE, curveX } from '../helpers/glutenTransferCurve';

type ThresholdChange = (value: number, isTransient: boolean) => void;

type ThresholdDrag = {
    pointerId: number;
    startX: number;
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
    const drag = useRef<ThresholdDrag | null>(null);

    // A panel closed mid-drag sends no pointer event, and the engine would keep a value the song does not have.
    useEffect(
        () => () => {
            if (drag.current) {
                putBack(drag.current);
                drag.current = null;
            }
        },
        []
    );

    function onPointerDown(event: PointerEvent<SVGSVGElement>): void {
        const { width } = event.currentTarget.getBoundingClientRect();
        if (!onThresholdChange || drag.current || event.button !== 0 || width <= 0) {
            return;
        }

        const anchor = isOnThresholdLine(event, threshold) ? threshold : levelUnderPointer(event);
        const { pointerId, clientX: startX } = event;
        drag.current = { pointerId, startX, threshold, anchor, previewed: null, change: onThresholdChange };
        event.currentTarget.setPointerCapture(pointerId);
        event.currentTarget.style.cursor = 'ew-resize';
        preview(drag.current, anchor);
    }

    function onPointerMove(event: PointerEvent<SVGSVGElement>): void {
        if (!onThresholdChange) {
            return;
        }
        const active = drag.current;
        if (!active) {
            event.currentTarget.style.cursor = isOnThresholdLine(event, threshold) ? 'ew-resize' : 'grab';
            return;
        }

        const { width } = event.currentTarget.getBoundingClientRect();
        if (active.pointerId !== event.pointerId || width <= 0) {
            return;
        }
        preview(active, clampToCurve(active.anchor + ((event.clientX - active.startX) / width) * RANGE_DB));
    }

    function endDrag(event: PointerEvent<SVGSVGElement>): void {
        const active = drag.current;
        if (!active || active.pointerId !== event.pointerId) {
            return;
        }
        const settled = active.previewed ?? active.threshold;
        drag.current = null;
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
