import { type ReactElement } from 'react';

import { type AutomationPoint } from '../../../../models/AutomationViewTypes';
import { LANE_HEIGHT } from '../../../helpers/automationViewHelpers';

import { buildCurveSpan } from './buildCurveSpan';
import { type LaneOverlayArea } from './buildLaneOverlayAreas';
import { buildPointValueLabels } from './buildPointValueLabels';
import { type KeyedPoint, type LaneGeometry } from './rowGeometry';

type LanePointLabelsProps = {
    points: readonly AutomationPoint[];
    keyedPoints: readonly KeyedPoint[];
    geometry: LaneGeometry;
    containerWidth: number;
    formatValue: (value: number) => string;
    /** The point whose label is drawn elsewhere for now. */
    omittedKey: string | null;
    keepClear: readonly LaneOverlayArea[];
};

export const LanePointLabels = ({
    points,
    keyedPoints,
    geometry,
    containerWidth,
    formatValue,
    omittedKey,
    keepClear,
}: LanePointLabelsProps): ReactElement => {
    const labels = buildPointValueLabels({
        points: keyedPoints.map(({ key, point }) => ({
            key,
            beat: point.beat,
            value: point.value,
            cx: geometry.beatToX(point.beat),
            cy: geometry.valueToY(point.value),
        })),
        width: containerWidth,
        height: LANE_HEIGHT,
        formatValue,
        omittedKey,
        keepClear,
        curveSpan: buildCurveSpan(points, geometry),
    });

    return (
        <>
            {labels.map((label) => (
                <text
                    key={label.key}
                    data-point-value-label="resting"
                    x={label.x}
                    y={label.y}
                    textAnchor={label.anchor}
                    className="pointer-events-none fill-[var(--color-automation-value)] text-caption"
                >
                    {label.text}
                </text>
            ))}
        </>
    );
};
