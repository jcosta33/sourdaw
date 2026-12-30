import { type ReactElement, type ReactNode } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import {
    CURVE_MAX_DB,
    CURVE_MIN_DB,
    CURVE_SIZE,
    curvePercentX,
    curveX,
    curveY,
    type GlutenCurveSettings,
    glutenMakeupDb,
    glutenOutputDb,
} from '../helpers/glutenTransferCurve';
import { useThresholdDrag } from '../hooks/useThresholdDrag';

type GlutenCurveProps = {
    settings: GlutenCurveSettings;
    /** Given when the threshold can be moved on the curve. See `useThresholdDrag`. */
    onThresholdChange?: (value: number, isTransient: boolean) => void;
    /** The first stage's name while a second one runs, which the curve does not include. Otherwise null. */
    onlyType?: string | null;
    /** Marks drawn over the curve, placed by `curvePercentX` and `curvePercentY`. */
    children?: ReactNode;
};

const GRID_PATH = [1, 2, 3, 4]
    .map((index) => (index * CURVE_SIZE) / 5)
    .map((at) => `M${at.toFixed(1)} 0V${CURVE_SIZE}M0 ${at.toFixed(1)}H${CURVE_SIZE}`)
    .join('');

const LEVEL_TICKS = [-48, -36, -24];
const LABEL_CLASS_NAME =
    'fill-screen-label stroke-screen font-display text-[11px] [paint-order:stroke] [stroke-width:5px] forced-colors:fill-[CanvasText] forced-colors:stroke-[Canvas]';
// SVG paint is not replaced under forced colours, so each mark names the system colour it takes. The guides
// are the text colour thinned, the grid more than the lines that are read against the curve.
const GRID_FORCED_CLASS_NAME = 'forced-colors:stroke-[CanvasText] forced-colors:[stroke-opacity:0.2]';
const GUIDE_FORCED_CLASS_NAME = 'forced-colors:stroke-[CanvasText] forced-colors:[stroke-opacity:0.6]';

function curvePath(settings: GlutenCurveSettings): string {
    const makeupDb = glutenMakeupDb(settings);
    const points = Array.from({ length: (CURVE_MAX_DB - CURVE_MIN_DB) * 2 + 1 }, (_, index) => {
        const level = CURVE_MIN_DB + index / 2;
        return `${curveX(level).toFixed(1)} ${curveY(glutenOutputDb(level, settings, makeupDb)).toFixed(1)}`;
    });
    return `M${points.join('L')}`;
}

/**
 * The grid, the 1:1 line, the threshold and the curve itself. Their geometry scales with the screen; their
 * strokes and dashes do not.
 */
const CurveMarks = ({ settings }: { settings: GlutenCurveSettings }): ReactElement => {
    const line = curvePath(settings);

    return (
        <>
            <path
                data-slot="curve-grid"
                d={GRID_PATH}
                fill="none"
                vectorEffect="non-scaling-stroke"
                className={cn('stroke-screen-grid', GRID_FORCED_CLASS_NAME)}
            />
            <path
                data-slot="curve-reference"
                d={`M0 ${CURVE_SIZE}L${CURVE_SIZE} 0`}
                fill="none"
                vectorEffect="non-scaling-stroke"
                strokeDasharray="2 5"
                className={cn('stroke-screen-reference', GUIDE_FORCED_CLASS_NAME)}
            />
            <path
                data-slot="curve-fill"
                d={`${line}L${CURVE_SIZE} 0L0 ${CURVE_SIZE}Z`}
                fillOpacity={0.13}
                className="fill-device-gluten forced-colors:fill-none"
            />
            <path
                data-slot="curve-threshold"
                d={`M${curveX(settings.threshold).toFixed(1)} 0V${CURVE_SIZE}`}
                fill="none"
                vectorEffect="non-scaling-stroke"
                strokeDasharray="3 4"
                strokeOpacity={0.45}
                className={cn('stroke-device-gluten', GUIDE_FORCED_CLASS_NAME)}
            />
            <path
                data-slot="curve-line"
                d={line}
                fill="none"
                vectorEffect="non-scaling-stroke"
                strokeWidth={2.2}
                strokeLinejoin="round"
                className="stroke-device-gluten forced-colors:stroke-[CanvasText]"
            />
        </>
    );
};

// Text and its distance from the edge are CSS pixels at every size of the screen.
const CurveLabels = ({ onlyType }: { onlyType: string | null }): ReactElement => (
    <>
        <text x={10} y={18} className={LABEL_CLASS_NAME}>
            {onlyType === null ? 'Out' : `Out, ${onlyType}`}
        </text>
        <text x="100%" dx={-10} y="100%" dy={-10} textAnchor="end" className={LABEL_CLASS_NAME}>
            In, dB
        </text>
        {LEVEL_TICKS.map((level) => (
            <text
                key={level}
                x={curvePercentX(level)}
                y="100%"
                dy={-10}
                textAnchor="middle"
                className={LABEL_CLASS_NAME}
            >
                {`−${-level}`}
            </text>
        ))}
    </>
);

export const GlutenCurve = ({
    settings,
    onThresholdChange,
    onlyType = null,
    children,
}: GlutenCurveProps): ReactElement => {
    const dragHandlers = useThresholdDrag(settings.threshold, onThresholdChange);

    return (
        <div className={cn('daw-screen aspect-square w-full overflow-hidden rounded-[3px]', FORCED_EDGE_CLASS_NAME)}>
            <svg
                role="img"
                aria-label={
                    onlyType === null
                        ? 'Gluten compressor transfer curve'
                        : `Gluten compressor transfer curve, showing ${onlyType} only, not the second stage`
                }
                // The drag is sideways, so a vertical swipe on the curve still scrolls the workspace.
                className={cn('block size-full select-none', onThresholdChange && 'touch-pan-y')}
                style={{ cursor: onThresholdChange ? 'grab' : undefined }}
                {...dragHandlers}
            >
                <svg viewBox={`0 0 ${CURVE_SIZE} ${CURVE_SIZE}`} width="100%" height="100%">
                    <CurveMarks settings={settings} />
                </svg>
                {children}
                <CurveLabels onlyType={onlyType} />
            </svg>
        </div>
    );
};
