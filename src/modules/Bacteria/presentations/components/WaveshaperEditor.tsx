/**
 * WaveshaperEditor — custom transfer function editor using a cubic Bezier curve.
 *
 * Users draw a transfer function f(x) by dragging the two control points of a
 * curve that runs from (-1, -1) to (1, 1).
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

/** The two control points; the end points are fixed. */
type DriveCurve = { x1: number; y1: number; x2: number; y2: number };

type Handle = 'first' | 'second';

type WaveshaperEditorProps = {
    curve: DriveCurve;
    /** Says whose curve this is. */
    detail?: string;
    onCurveChange: (curve: DriveCurve) => void;
};

type Drag = { handle: Handle; pointerId: number; startX: number; startY: number };

type Draft = { handle: Handle; point: Point };

const HANDLES = ['first', 'second'] as const;
const START: Point = { x: -1, y: -1 };
const END: Point = { x: 1, y: 1 };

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

function handlePoints(curve: DriveCurve): Record<Handle, Point> {
    return { first: { x: curve.x1, y: curve.y1 }, second: { x: curve.x2, y: curve.y2 } };
}

function curvePath(curve: DriveCurve): string {
    const { first, second } = handlePoints(curve);
    return `M${screenText(START)}C${screenText(first)} ${screenText(second)} ${screenText(END)}`;
}

function moveHandle(curve: DriveCurve, { handle, point }: Draft): DriveCurve {
    if (handle === 'first') {
        return { ...curve, x1: point.x, y1: point.y };
    }
    return { ...curve, x2: point.x, y2: point.y };
}

/** The nearer handle within reach of the pointer, the first of two on top of each other. */
function nearestHandle(curve: DriveCurve, pointer: { x: number; y: number; width: number; height: number }) {
    const points = handlePoints(curve);
    let nearest: Handle | null = null;
    let nearestDistance = GRAB_DISTANCE_PX;

    for (const handle of HANDLES) {
        const { x, y } = toScreen(points[handle]);
        const distance = Math.hypot(pointer.x - (x / 100) * pointer.width, pointer.y - (y / 100) * pointer.height);
        if (distance < nearestDistance) {
            nearest = handle;
            nearestDistance = distance;
        }
    }

    return nearest;
}

function useControlPointDrag({ curve, onCurveChange }: WaveshaperEditorProps) {
    const [draft, setDraft] = useState<Draft | null>(null);
    const dragRef = useRef<Drag | null>(null);

    let shown = curve;
    if (draft) {
        shown = moveHandle(curve, draft);
    }

    const ownDrag = (event: PointerEvent<HTMLDivElement>): Drag | null => {
        if (dragRef.current?.pointerId !== event.pointerId) {
            return null;
        }
        return dragRef.current;
    };

    const endDrag = (): void => {
        dragRef.current = null;
        setDraft(null);
    };

    const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
        if (dragRef.current) {
            return;
        }
        const pointer = readScreenPointer(event, POINT_INSET_PX);
        if (!pointer) {
            return;
        }
        const handle = nearestHandle(curve, pointer);
        if (!handle) {
            return;
        }
        dragRef.current = { handle, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY };
        event.currentTarget.setPointerCapture(event.pointerId);
    };

    const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
        const drag = ownDrag(event);
        if (!drag) {
            return;
        }
        // A move event at the place of the press is no movement: the handle must not jump under the pointer.
        if (!draft && event.clientX === drag.startX && event.clientY === drag.startY) {
            return;
        }
        const pointer = readScreenPointer(event, POINT_INSET_PX);
        if (!pointer) {
            return;
        }
        const point = {
            x: Math.max(-1, Math.min(1, (pointer.x / pointer.width) * 2 - 1)),
            y: Math.max(-1, Math.min(1, 1 - (pointer.y / pointer.height) * 2)),
        };
        setDraft({ handle: drag.handle, point });
    };

    const onPointerUp = (event: PointerEvent<HTMLDivElement>): void => {
        if (!ownDrag(event)) {
            return;
        }
        if (draft) {
            onCurveChange(shown);
        }
        endDrag();
    };

    // A release ends the drag before its capture is lost, so this only ends a drag that was not released.
    const abandon = (event: PointerEvent<HTMLDivElement>): void => {
        if (ownDrag(event)) {
            endDrag();
        }
    };

    return {
        shown,
        pointer: {
            onPointerDown,
            onPointerMove,
            onPointerUp,
            onPointerCancel: abandon,
            onLostPointerCapture: abandon,
        },
    };
}

/** The handle lines, control points and end points. They stay their CSS-pixel size on a screen of any shape. */
const ControlPoints = ({ curve }: { curve: DriveCurve }): ReactElement => {
    const points = handlePoints(curve);
    const start = toScreen(START);
    const end = toScreen(END);
    const handles = [
        { name: 'first', from: start, to: toScreen(points.first) },
        { name: 'second', from: end, to: toScreen(points.second) },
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
            <circle cx={`${start.x}%`} cy={`${start.y}%`} r={3} className={ANCHOR_CLASS_NAME} />
            <circle cx={`${end.x}%`} cy={`${end.y}%`} r={3} className={ANCHOR_CLASS_NAME} />
        </g>
    );
};

export const WaveshaperEditor = (props: WaveshaperEditorProps): ReactElement => {
    const { shown, pointer } = useControlPointDrag(props);

    return (
        <ShapeEditorFrame
            title="Drive curve"
            tip="Shapes this band's Drive when its type is Custom."
            detail={props.detail}
            pointer={pointer}
        >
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
                            d={curvePath(shown)}
                            fill="none"
                            vectorEffect="non-scaling-stroke"
                            strokeWidth={2.2}
                            strokeLinejoin="round"
                            className={LINE_CLASS_NAME}
                        />
                    </svg>
                    <ControlPoints curve={shown} />
                </svg>
            </PointPlot>
        </ShapeEditorFrame>
    );
};
