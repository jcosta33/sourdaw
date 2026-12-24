import { type PointerEvent, useRef } from 'react';

import { CURVE_MAX_DB, CURVE_MIN_DB, CURVE_SIZE, curveX } from '../helpers/glutenTransferCurve';

type ThresholdDrag = {
    pointerId: number;
    startX: number;
    startY: number;
    threshold: number;
    /** The press took hold of the line, so the threshold moves from where it is. */
    holdsLine: boolean;
};

/** How far either side of the threshold line a press takes hold of it, in screen pixels. */
const LINE_REACH_PX = 12;
const RANGE_DB = CURVE_MAX_DB - CURVE_MIN_DB;

function isOnThresholdLine(event: PointerEvent<SVGSVGElement>, threshold: number): boolean {
    const rect = event.currentTarget.getBoundingClientRect();
    const lineX = rect.left + (curveX(threshold) / CURVE_SIZE) * rect.width;
    return Math.abs(event.clientX - lineX) <= LINE_REACH_PX;
}

/** Where the pointer puts the threshold: along the line's own movement, or at the pressed height. */
function thresholdAt(event: PointerEvent<SVGSVGElement>, drag: ThresholdDrag): number {
    const rect = event.currentTarget.getBoundingClientRect();
    const across = ((event.clientX - drag.startX) / rect.width) * RANGE_DB;
    const up = ((drag.startY - event.clientY) / rect.height) * RANGE_DB;
    const pressed = CURVE_MAX_DB - ((event.clientY - rect.top) / rect.height) * RANGE_DB;
    const level = drag.holdsLine ? drag.threshold + across + up : pressed;

    return Math.max(CURVE_MIN_DB, Math.min(CURVE_MAX_DB, level));
}

/**
 * Moving the threshold by pointer on the curve. `onThresholdChange` follows `RotaryKnob`'s contract:
 * transient while the pointer moves, then one settled value, so a drag is one undo entry. A cancelled
 * drag puts the old value back.
 */
export function useThresholdDrag(
    threshold: number,
    onThresholdChange: ((value: number, isTransient: boolean) => void) | undefined
) {
    const drag = useRef<ThresholdDrag | null>(null);
    const draggedThreshold = useRef<number | null>(null);

    function onPointerDown(event: PointerEvent<SVGSVGElement>): void {
        if (!onThresholdChange || drag.current) {
            return;
        }

        const holdsLine = isOnThresholdLine(event, threshold);
        drag.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            threshold,
            holdsLine,
        };
        draggedThreshold.current = null;
        event.currentTarget.setPointerCapture(event.pointerId);
        event.currentTarget.style.cursor = holdsLine ? 'ew-resize' : 'grabbing';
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

        const rect = event.currentTarget.getBoundingClientRect();
        const moved = event.clientX !== active.startX || event.clientY !== active.startY;
        const isUntouched = draggedThreshold.current === null && !moved;
        if (active.pointerId !== event.pointerId || rect.width <= 0 || rect.height <= 0 || isUntouched) {
            return;
        }

        const next = thresholdAt(event, active);
        if (next === (draggedThreshold.current ?? active.threshold)) {
            return;
        }
        draggedThreshold.current = next;
        onThresholdChange(next, true);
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
