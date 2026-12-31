/**
 * BezierLfoEditor — ShaperBox-style custom LFO curve editor.
 *
 * Users draw arbitrary LFO shapes using cubic Bezier curves with
 * grid snapping. Supports rhythmic ducking patterns.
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

type LfoPoint = {
    pos: Point; // (0-1, 0-1) normalized position
    cp1: Point; // control point before
    cp2: Point; // control point after
};

type BezierLfoEditorProps = {
    points: LfoPoint[];
    onPointsChange: (points: LfoPoint[]) => void;
    gridDivisions?: number;
};

// Control-handle x positions stay inside [0,1]: fromScreen() clamps any dragged
// handle to that range, so a default outside it (e.g. x:-0.05 / x:1.05) can never
// be restored once the user grabs it — keep defaults reachable.
export const DEFAULT_POINTS: LfoPoint[] = [
    { pos: { x: 0, y: 0.5 }, cp1: { x: 0, y: 0.5 }, cp2: { x: 0.1, y: 0.9 } },
    { pos: { x: 0.25, y: 1 }, cp1: { x: 0.15, y: 1 }, cp2: { x: 0.35, y: 1 } },
    { pos: { x: 0.5, y: 0.5 }, cp1: { x: 0.4, y: 0.1 }, cp2: { x: 0.6, y: 0.5 } },
    { pos: { x: 0.75, y: 0 }, cp1: { x: 0.65, y: 0 }, cp2: { x: 0.85, y: 0 } },
    { pos: { x: 1, y: 0.5 }, cp1: { x: 0.9, y: 0.1 }, cp2: { x: 1, y: 0.5 } },
];

const GRAB_DISTANCE_PX = 8;

/** A point's place on the screen, in percent from its top left. */
function toScreen(point: Point): Point {
    return { x: point.x * 100, y: (1 - point.y) * 100 };
}

function fromScreen(fractionX: number, fractionY: number): Point {
    return {
        x: Math.max(0, Math.min(1, fractionX)),
        y: Math.max(0, Math.min(1, 1 - fractionY)),
    };
}

function snap(dragged: Point, gridDivisions: number): Point {
    const snapX = Math.round(dragged.x * gridDivisions) / gridDivisions;
    const snapY = Math.round(dragged.y * 4) / 4;
    const snapped = { x: dragged.x, y: dragged.y };
    if (Math.abs(dragged.x - snapX) < 0.02) {
        snapped.x = snapX;
    }
    if (Math.abs(dragged.y - snapY) < 0.03) {
        snapped.y = snapY;
    }
    return snapped;
}

function screenText(point: Point): string {
    const { x, y } = toScreen(point);
    return `${x} ${y}`;
}

/** Empty when there is no span to draw. */
function curvePath(points: LfoPoint[]): string {
    const [first, ...rest] = points;
    if (!first || rest.length === 0) {
        return '';
    }
    let previous = first;
    let path = `M${screenText(first.pos)}`;
    for (const point of rest) {
        path += `C${screenText(previous.cp2)} ${screenText(point.cp1)} ${screenText(point.pos)}`;
        previous = point;
    }
    return path;
}

function gridPath(gridDivisions: number): string {
    const columns = Array.from({ length: gridDivisions - 1 }, (_, index) => {
        const x = ((index + 1) * 100) / gridDivisions;
        return `M${x} -100V200`;
    });
    // The lines start and end outside the plot, so they reach the screen's own edges.
    return `${columns.join('')}M-100 25H200M-100 75H200`;
}

function usePointDrag({ points: initialPoints, onPointsChange, gridDivisions = 8 }: BezierLfoEditorProps) {
    const [points, setPoints] = useState<LfoPoint[]>(initialPoints.length > 0 ? initialPoints : DEFAULT_POINTS);
    const dragRef = useRef<{ pointIdx: number; part: keyof LfoPoint } | null>(null);

    const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
        const pointer = readScreenPointer(event, POINT_INSET_PX);
        if (!pointer) {
            return;
        }

        for (const [pointIdx, point] of points.entries()) {
            for (const part of ['pos', 'cp1', 'cp2'] as const) {
                const { x, y } = toScreen(point[part]);
                const distance = Math.hypot(
                    pointer.x - (x / 100) * pointer.width,
                    pointer.y - (y / 100) * pointer.height
                );
                if (distance < GRAB_DISTANCE_PX) {
                    dragRef.current = { pointIdx, part };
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
        // Snap to grid if close
        const dragged = snap(fromScreen(pointer.x / pointer.width, pointer.y / pointer.height), gridDivisions);

        setPoints(
            points.map((point, index) => {
                if (index !== drag.pointIdx) {
                    return point;
                }
                return { ...point, [drag.part]: dragged };
            })
        );
    };

    const onPointerUp = (): void => {
        if (dragRef.current) {
            onPointsChange(points);
            dragRef.current = null;
        }
    };

    const onPointerCancel = (): void => {
        dragRef.current = null;
    };

    return { points, pointer: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel } };
}

/** A point with its two handles. Each stays its CSS-pixel size on a screen of any shape. */
const LfoHandles = ({ point }: { point: LfoPoint }): ReactElement => {
    const anchor = toScreen(point.pos);
    const handles = [
        { name: 'cp1', at: toScreen(point.cp1) },
        { name: 'cp2', at: toScreen(point.cp2) },
    ];

    return (
        <g>
            {handles.map(({ name, at }) => (
                <line
                    key={name}
                    x1={`${at.x}%`}
                    y1={`${at.y}%`}
                    x2={`${anchor.x}%`}
                    y2={`${anchor.y}%`}
                    strokeOpacity={0.75}
                    className={LINE_CLASS_NAME}
                />
            ))}
            {handles.map(({ name, at }) => (
                <circle key={name} cx={`${at.x}%`} cy={`${at.y}%`} r={3} className={MARK_CLASS_NAME} />
            ))}
            <circle cx={`${anchor.x}%`} cy={`${anchor.y}%`} r={4} className={ANCHOR_CLASS_NAME} />
        </g>
    );
};

const LfoCurve = ({ points, gridDivisions }: { points: LfoPoint[]; gridDivisions: number }): ReactElement => {
    const line = curvePath(points);

    return (
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" width="100%" height="100%" className="overflow-visible">
            <path
                d={gridPath(gridDivisions)}
                fill="none"
                vectorEffect="non-scaling-stroke"
                className={GRID_CLASS_NAME}
            />
            <path
                d="M-100 50H200"
                fill="none"
                vectorEffect="non-scaling-stroke"
                strokeDasharray="2 5"
                className={REFERENCE_CLASS_NAME}
            />
            {line === '' ? null : (
                <>
                    <path
                        d={`${line}L100 100V200H0V100Z`}
                        fillOpacity={0.1}
                        className="fill-device-bacteria forced-colors:fill-none"
                    />
                    <path
                        data-slot="shape-curve"
                        d={line}
                        fill="none"
                        vectorEffect="non-scaling-stroke"
                        strokeWidth={2.2}
                        strokeLinejoin="round"
                        className={LINE_CLASS_NAME}
                    />
                </>
            )}
        </svg>
    );
};

export const BezierLfoEditor = (props: BezierLfoEditorProps): ReactElement => {
    const { gridDivisions = 8 } = props;
    const { points, pointer } = usePointDrag(props);

    return (
        <ShapeEditorFrame title="Drawn LFO" pointer={pointer}>
            <PointPlot>
                <svg role="img" aria-label="Drawn LFO shape" className="size-full overflow-visible">
                    <LfoCurve points={points} gridDivisions={gridDivisions} />
                    {Array.from(points.entries(), ([slot, point]) => (
                        <LfoHandles key={slot} point={point} />
                    ))}
                </svg>
            </PointPlot>
        </ShapeEditorFrame>
    );
};
