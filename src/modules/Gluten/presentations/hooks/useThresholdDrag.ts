import { type PointerEvent, useRef } from 'react';

import { CURVE_MAX_DB, CURVE_MIN_DB, CURVE_SIZE, curveX } from '../helpers/glutenTransferCurve';

type ThresholdDrag = {
    pointerId: number;
    startX: number;
    /** The threshold before the press, which a cancelled drag puts back. */
    threshold: number;
    /** The level the line has at `startX`, which the drag moves it from. */
    anchor: number;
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

/**
 * Moving the threshold by pointer on the curve, sideways only. A press on the line takes hold of it; a
 * press elsewhere brings the line under the pointer first. `onThresholdChange` follows `RotaryKnob`'s
 * contract: transient while the pointer moves, then one settled value, so a press and its drag are one
 * undo entry. A cancelled drag puts the old value back.
 */
export function useThresholdDrag(
    threshold: number,
    onThresholdChange: ((value: number, isTransient: boolean) => void) | undefined
) {
    const drag = useRef<ThresholdDrag | null>(null);
    const draggedThreshold = useRef<number | null>(null);

    function preview(active: ThresholdDrag, next: number): void {
        if (next === (draggedThreshold.current ?? active.threshold)) {
            return;
        }
        draggedThreshold.current = next;
        onThresholdChange?.(next, true);
    }

    function onPointerDown(event: PointerEvent<SVGSVGElement>): void {
        const { width } = event.currentTarget.getBoundingClientRect();
        if (!onThresholdChange || drag.current || event.button !== 0 || width <= 0) {
            return;
        }

        const anchor = isOnThresholdLine(event, threshold) ? threshold : levelUnderPointer(event);
        const active = { pointerId: event.pointerId, startX: event.clientX, threshold, anchor };
        drag.current = active;
        draggedThreshold.current = null;
        event.currentTarget.setPointerCapture(event.pointerId);
        event.currentTarget.style.cursor = 'ew-resize';
        preview(active, anchor);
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
        const settled = draggedThreshold.current;
        drag.current = null;
        draggedThreshold.current = null;
        event.currentTarget.style.cursor = isOnThresholdLine(event, settled ?? active.threshold) ? 'ew-resize' : 'grab';
        if (settled === null || settled === active.threshold) {
            return;
        }
        if (event.type === 'pointerup') {
            onThresholdChange?.(settled, false);
        } else {
            onThresholdChange?.(active.threshold, true);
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
