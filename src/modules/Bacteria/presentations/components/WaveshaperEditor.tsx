/**
 * WaveshaperEditor — custom transfer function editor using cubic Bezier curves.
 *
 * Users draw a transfer function f(x) with draggable control points.
 * Evaluates the curve using the Bernstein basis with C¹ continuity.
 */
import { type PointerEvent, type ReactElement, useRef, useState } from 'react';

import { POINT_INSET_PX, readScreenPointer } from '../helpers/readScreenPointer';
import {
    ANCHOR_CLASS_NAME,
    GRID_CLASS_NAME,
    LINE_CLASS_NAME,
    MARK_CLASS_NAME,
    REFERENCE_CLASS_NAME,
} from '../helpers/shapePaint';

import { PointPlot } from './PointPlot';
import { ShapeEditorFrame } from './ShapeEditorFrame';

type Point = { x: number; y: number };

type BezierSegment = {
    p0: Point;
    p1: Point; // control point 1
    p2: Point; // control point 2
    p3: Point;
};

type WaveshaperEditorProps = {
    segments: BezierSegment[];
    onSegmentsChange: (segments: BezierSegment[]) => void;
};

type ControlKey = 'p1' | 'p2';

const DEFAULT_SEGMENTS: BezierSegment[] = [
    {
        p0: { x: -1, y: -1 },
        p1: { x: -0.33, y: -0.33 },
        p2: { x: 0.33, y: 0.33 },
        p3: { x: 1, y: 1 },
    },
];

const GRAB_DISTANCE_PX = 10;
// The lines start and end outside the plot, so they reach the screen's own edges.
const GRID_PATH = 'M25 -100V200M50 -100V200M75 -100V200M-100 25H200M-100 50H200M-100 75H200';

/** A point's place on the screen, in percent from its top left. */
function toScreen(point: Point): Point {
    return { x: (point.x + 1) * 50, y: (1 - point.y) * 50 };
}

function screenText(point: Point): string {
    const { x, y } = toScreen(point);
    return `${x} ${y}`;
}

function curvePath(segments: BezierSegment[]): string {
    const parts = segments.map(
        ({ p0, p1, p2, p3 }) => `M${screenText(p0)}C${screenText(p1)} ${screenText(p2)} ${screenText(p3)}`
    );
    return parts.join('');
}

function useControlPointDrag({ segments: initialSegments, onSegmentsChange }: WaveshaperEditorProps) {
    const [segments, setSegments] = useState<BezierSegment[]>(
        initialSegments.length > 0 ? initialSegments : DEFAULT_SEGMENTS
    );
    const dragRef = useRef<{ segIdx: number; pointKey: ControlKey } | null>(null);

    const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
        const pointer = readScreenPointer(event, POINT_INSET_PX);
        if (!pointer) {
            return;
        }

        // Find closest control point
        for (const [segIdx, segment] of segments.entries()) {
            for (const pointKey of ['p1', 'p2'] as const) {
                const { x, y } = toScreen(segment[pointKey]);
                const distance = Math.hypot(
                    pointer.x - (x / 100) * pointer.width,
                    pointer.y - (y / 100) * pointer.height
                );
                if (distance < GRAB_DISTANCE_PX) {
                    dragRef.current = { segIdx, pointKey };
                    event.currentTarget.setPointerCapture(event.pointerId);
                    return;
                }
            }
        }
    };

    const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
        const drag = dragRef.current;
        if (!drag) {
            return;
        }
        const pointer = readScreenPointer(event, POINT_INSET_PX);
        if (!pointer) {
            return;
        }
        const dragged = {
            x: Math.max(-1, Math.min(1, (pointer.x / pointer.width) * 2 - 1)),
            y: Math.max(-1, Math.min(1, 1 - (pointer.y / pointer.height) * 2)),
        };

        setSegments(
            segments.map((segment, index) => {
                if (index !== drag.segIdx) {
                    return segment;
                }
                return { ...segment, [drag.pointKey]: dragged };
            })
        );
    };

    const onPointerUp = (): void => {
        if (dragRef.current) {
            onSegmentsChange(segments);
            dragRef.current = null;
        }
    };

    const onPointerCancel = (): void => {
        dragRef.current = null;
    };

    return { segments, pointer: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel } };
}

/** The handle lines, control points and end points. They stay their CSS-pixel size on a screen of any shape. */
const ControlPoints = ({ segment }: { segment: BezierSegment }): ReactElement => {
    const p0 = toScreen(segment.p0);
    const p1 = toScreen(segment.p1);
    const p2 = toScreen(segment.p2);
    const p3 = toScreen(segment.p3);
    const handles = [
        { name: 'p1', from: p0, to: p1 },
        { name: 'p2', from: p3, to: p2 },
    ];

    return (
        <g>
            {handles.map(({ name, from, to }) => (
                <line
                    key={name}
                    x1={`${from.x}%`}
                    y1={`${from.y}%`}
                    x2={`${to.x}%`}
                    y2={`${to.y}%`}
                    strokeOpacity={0.75}
                    className={LINE_CLASS_NAME}
                />
            ))}
            {handles.map(({ name, to }) => (
                <circle key={name} cx={`${to.x}%`} cy={`${to.y}%`} r={4} className={MARK_CLASS_NAME} />
            ))}
            <circle cx={`${p0.x}%`} cy={`${p0.y}%`} r={3} className={ANCHOR_CLASS_NAME} />
            <circle cx={`${p3.x}%`} cy={`${p3.y}%`} r={3} className={ANCHOR_CLASS_NAME} />
        </g>
    );
};

export const WaveshaperEditor = (props: WaveshaperEditorProps): ReactElement => {
    const { segments, pointer } = useControlPointDrag(props);

    return (
        <ShapeEditorFrame title="Drive curve" pointer={pointer}>
            <PointPlot>
                <svg role="img" aria-label="Drive transfer curve" className="size-full overflow-visible">
                    <svg
                        viewBox="0 0 100 100"
                        preserveAspectRatio="none"
                        width="100%"
                        height="100%"
                        className="overflow-visible"
                    >
                        <path d={GRID_PATH} fill="none" vectorEffect="non-scaling-stroke" className={GRID_CLASS_NAME} />
                        <path
                            d="M0 100L100 0"
                            fill="none"
                            vectorEffect="non-scaling-stroke"
                            strokeDasharray="2 5"
                            className={REFERENCE_CLASS_NAME}
                        />
                        <path
                            data-slot="shape-curve"
                            d={curvePath(segments)}
                            fill="none"
                            vectorEffect="non-scaling-stroke"
                            strokeWidth={2.2}
                            strokeLinejoin="round"
                            className={LINE_CLASS_NAME}
                        />
                    </svg>
                    {Array.from(segments.entries(), ([slot, segment]) => (
                        <ControlPoints key={slot} segment={segment} />
                    ))}
                </svg>
            </PointPlot>
        </ShapeEditorFrame>
    );
};
