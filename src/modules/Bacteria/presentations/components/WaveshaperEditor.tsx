/**
 * WaveshaperEditor — custom transfer function editor using a cubic Bezier curve.
 *
 * Users draw a transfer function f(x) by moving the two control points of a
 * curve that runs from (-1, -1) to (1, 1), with the pointer or the arrow keys.
 * Until a curve is drawn, the line is the soft clip that plays instead.
 */
import { type ReactElement } from 'react';

import { BACTERIA_DRIVE_CURVE_SPAN } from '../../models/BacteriaPatch';
import { DRIVE_CURVE_END, DRIVE_CURVE_START } from '../helpers/driveCurveLevels';
import {
    ANCHOR_CLASS_NAME,
    GRID_CLASS_NAME,
    LINE_CLASS_NAME,
    MARK_CLASS_NAME,
    REFERENCE_CLASS_NAME,
} from '../helpers/shapePaint';
import {
    type DriveCurve,
    DRIVE_CURVE_HANDLES,
    type DriveCurveHandle,
    handlePoints,
    toScreen,
    useDriveCurveEditing,
} from '../hooks/useDriveCurveEditing';

import { PointPlot } from './PointPlot';
import { ShapeEditorFrame } from './ShapeEditorFrame';

type WaveshaperEditorProps = {
    curve: DriveCurve;
    /** False until a curve has been drawn; the handles then stand where a first drawing starts. */
    drawn: boolean;
    /** Says whose curve this is. */
    detail?: string;
    onCurveChange: (curve: DriveCurve) => void;
    /** Takes a drawn curve back to undrawn. */
    onReset: () => void;
};

const HANDLE_NAMES: Record<DriveCurveHandle, string> = { first: 'First handle', second: 'Second handle' };

// The lines start and end outside the plot, so they reach the screen's own edges.
const GRID_PATH = 'M25 -100V200M50 -100V200M75 -100V200M-100 25H200M-100 50H200M-100 75H200';

function screenText(point: { x: number; y: number }): string {
    const { x, y } = toScreen(point);
    return `${x} ${y}`;
}

function curvePath(curve: DriveCurve): string {
    const { first, second } = handlePoints(curve);
    const from = screenText(DRIVE_CURVE_START);
    return `M${from}C${screenText(first)} ${screenText(second)} ${screenText(DRIVE_CURVE_END)}`;
}

const SOFT_CLIP_SEGMENTS = 100;

/** What an undrawn band plays: the drawing's x is the level after Drive over the span, its y that level's `tanh`. */
const SOFT_CLIP_PATH = `M${Array.from({ length: SOFT_CLIP_SEGMENTS + 1 }, (_, index) => {
    const x = (index / SOFT_CLIP_SEGMENTS) * 2 - 1;
    return screenText({ x, y: Math.tanh(x * BACTERIA_DRIVE_CURVE_SPAN) });
}).join('L')}`;

/** Where the level out equals the level in, up to full scale out. */
const UNITY_PATH = `M${screenText({ x: -1 / BACTERIA_DRIVE_CURVE_SPAN, y: -1 })}L${screenText({
    x: 1 / BACTERIA_DRIVE_CURVE_SPAN,
    y: 1,
})}`;

/** The handle lines, control points and end points. They stay their CSS-pixel size on a screen of any shape. */
const ControlPoints = ({ curve }: { curve: DriveCurve }): ReactElement => {
    const points = handlePoints(curve);
    const start = toScreen(DRIVE_CURVE_START);
    const end = toScreen(DRIVE_CURVE_END);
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

type HandleSlidersProps = {
    curve: DriveCurve;
    /** The handle that keys hold, whose Escape is then its own. */
    keyHandle: DriveCurveHandle | null;
    keys: ReturnType<typeof useDriveCurveEditing>['keys'];
};

/** What the keyboard and a screen reader reach: one slider over each handle, which the pointer passes through. */
const HandleSliders = ({ curve, keyHandle, keys }: HandleSlidersProps): ReactElement => {
    const points = handlePoints(curve);

    return (
        <>
            {DRIVE_CURVE_HANDLES.map((handle) => {
                const at = toScreen(points[handle]);
                const input = Math.round(points[handle].x * 100);
                const output = Math.round(points[handle].y * 100);
                const ownsEscape = keyHandle === handle;
                return (
                    <div
                        key={handle}
                        role="slider"
                        tabIndex={0}
                        aria-label={HANDLE_NAMES[handle]}
                        aria-valuemin={-100}
                        aria-valuemax={100}
                        aria-valuenow={input}
                        aria-valuetext={`Input ${input}%, output ${output}%`}
                        data-owns-escape={ownsEscape ? '' : undefined}
                        className="pointer-events-none absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring forced-colors:focus-visible:outline-[CanvasText]"
                        style={{ left: `${at.x}%`, top: `${at.y}%` }}
                        onKeyDown={(event) => keys.onKeyDown(handle, event)}
                        onKeyUp={keys.onKeyUp}
                        onBlur={keys.onBlur}
                    />
                );
            })}
        </>
    );
};

export const WaveshaperEditor = (props: WaveshaperEditorProps): ReactElement => {
    const { curve, drawn, detail, onCurveChange, onReset } = props;
    const { shown, held, keyHandle, pointer, keys } = useDriveCurveEditing({ curve, drawn, onCurveChange, onReset });

    let line = SOFT_CLIP_PATH;
    if (drawn || held) {
        line = curvePath(shown);
    }

    return (
        <ShapeEditorFrame
            title="Drive curve"
            tip="Shapes this band's Drive when its type is Custom. Double-click to reset."
            detail={detail}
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
                            d={UNITY_PATH}
                            fill="none"
                            vectorEffect="non-scaling-stroke"
                            strokeDasharray="2 5"
                            className={REFERENCE_CLASS_NAME}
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
                    </svg>
                    <ControlPoints curve={shown} />
                </svg>
                <HandleSliders curve={shown} keyHandle={keyHandle} keys={keys} />
            </PointPlot>
        </ShapeEditorFrame>
    );
};
