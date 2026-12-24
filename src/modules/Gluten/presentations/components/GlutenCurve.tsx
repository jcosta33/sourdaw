import { type PointerEvent, type ReactElement, type ReactNode, useRef } from 'react';

import {
    CURVE_MAX_DB,
    CURVE_MIN_DB,
    CURVE_SIZE,
    curveX,
    curveY,
    type GlutenCurveSettings,
    glutenOutputDb,
} from '../helpers/glutenTransferCurve';

type GlutenCurveProps = {
    settings: GlutenCurveSettings;
    /**
     * `isTransient` is true for every intermediate value of a drag and false for
     * the value the pointer settles on, matching `RotaryKnob`'s contract. The
     * owning view commits only the non-transient call, so one drag across the
     * curve is one undo entry rather than one per pointer-move.
     */
    onThresholdChange?: (value: number, isTransient: boolean) => void;
    /** Marks drawn over the curve, in its coordinates. */
    children?: ReactNode;
};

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

const GRID_PATH = [1, 2, 3, 4]
    .map((index) => (index * CURVE_SIZE) / 5)
    .map((at) => `M${at.toFixed(1)} 0V${CURVE_SIZE}M0 ${at.toFixed(1)}H${CURVE_SIZE}`)
    .join('');

const LEVEL_TICKS = [-48, -36, -24];
const LABEL_CLASS_NAME =
    'fill-screen-label stroke-screen font-display text-[11px] [paint-order:stroke] [stroke-width:5px]';

function curvePath(settings: GlutenCurveSettings): string {
    const points = Array.from({ length: RANGE_DB * 2 + 1 }, (_, index) => {
        const level = CURVE_MIN_DB + index / 2;
        return `${curveX(level).toFixed(1)} ${curveY(glutenOutputDb(level, settings)).toFixed(1)}`;
    });
    return `M${points.join('L')}`;
}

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

export const GlutenCurve = ({ settings, onThresholdChange, children }: GlutenCurveProps): ReactElement => {
    const drag = useRef<ThresholdDrag | null>(null);
    const draggedThreshold = useRef<number | null>(null);
    const { threshold } = settings;
    const line = curvePath(settings);

    function handlePointerDown(event: PointerEvent<SVGSVGElement>): void {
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

    function handlePointerMove(event: PointerEvent<SVGSVGElement>): void {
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

    return (
        <div className="daw-screen aspect-square w-full overflow-hidden rounded-[3px]">
            <svg
                viewBox={`0 0 ${CURVE_SIZE} ${CURVE_SIZE}`}
                role="img"
                aria-label="Gluten compressor transfer curve"
                className="block size-full select-none"
                style={{ cursor: onThresholdChange ? 'grab' : undefined }}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                onLostPointerCapture={endDrag}
            >
                <path d={GRID_PATH} fill="none" className="stroke-screen-grid" />
                <path
                    d={`M0 ${CURVE_SIZE}L${CURVE_SIZE} 0`}
                    fill="none"
                    strokeDasharray="2 5"
                    className="stroke-screen-reference"
                />
                <path
                    data-slot="curve-fill"
                    d={`${line}L${CURVE_SIZE} 0L0 ${CURVE_SIZE}Z`}
                    fillOpacity={0.13}
                    className="fill-device-gluten"
                />
                <path
                    data-slot="curve-threshold"
                    d={`M${curveX(threshold).toFixed(1)} 0V${CURVE_SIZE}`}
                    fill="none"
                    strokeDasharray="3 4"
                    strokeOpacity={0.45}
                    className="stroke-device-gluten"
                />
                <path
                    data-slot="curve-line"
                    d={line}
                    fill="none"
                    strokeWidth={2.2}
                    strokeLinejoin="round"
                    className="stroke-device-gluten"
                />
                {children}
                <text x={10} y={18} className={LABEL_CLASS_NAME}>
                    Out
                </text>
                <text x={CURVE_SIZE - 10} y={CURVE_SIZE - 10} textAnchor="end" className={LABEL_CLASS_NAME}>
                    In, dB
                </text>
                {LEVEL_TICKS.map((level) => (
                    <text
                        key={level}
                        x={curveX(level)}
                        y={CURVE_SIZE - 10}
                        textAnchor="middle"
                        className={LABEL_CLASS_NAME}
                    >
                        {`−${-level}`}
                    </text>
                ))}
            </svg>
        </div>
    );
};
