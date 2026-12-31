import { evaluateAutomationCurve } from '#/utils/automationCurve';

import { type AutomationPoint } from '../../../../models/AutomationViewTypes';

import { type LaneGeometry } from './rowGeometry';

/** The highest and lowest the curve reaches, in lane pixels from the top. */
export type VerticalSpan = { top: number; bottom: number };

/**
 * Null where no curve runs between the two positions. The walk stops once `isSettled` holds, so it must
 * stay true for every wider span.
 */
export type CurveSpan = (
    leftX: number,
    rightX: number,
    isSettled?: (span: VerticalSpan) => boolean
) => VerticalSpan | null;

type CurveSpanGeometry = Pick<LaneGeometry, 'beatToX' | 'xToBeat' | 'valueToY'>;

const SAMPLE_STEP = 2;

/** The first segment to end at or after `beat`, by bisection over points in beat order. */
const firstSegmentReaching = (points: readonly AutomationPoint[], beat: number): number => {
    let low = 0;
    let high = points.length - 1;
    while (low < high) {
        const middle = Math.floor((low + high) / 2);
        const end = points[middle + 1];
        if (end !== undefined && end.beat < beat) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    return low;
};

export const buildCurveSpan =
    (points: readonly AutomationPoint[], { beatToX, xToBeat, valueToY }: CurveSpanGeometry): CurveSpan =>
    (leftX, rightX, isSettled) => {
        let top = Number.POSITIVE_INFINITY;
        let bottom = Number.NEGATIVE_INFINITY;
        const include = (value: number): void => {
            const y = valueToY(value);
            top = Math.min(top, y);
            bottom = Math.max(bottom, y);
        };

        for (let index = firstSegmentReaching(points, xToBeat(leftX)); index < points.length - 1; index++) {
            const firstPoint = points[index];
            const secondPoint = points[index + 1];
            if (firstPoint === undefined || secondPoint === undefined || beatToX(firstPoint.beat) > rightX) {
                break;
            }
            const endX = beatToX(secondPoint.beat);
            if (endX < leftX) {
                continue;
            }
            const segment = { firstPoint, secondPoint, previousPoint: points[index - 1], nextPoint: points[index + 2] };
            const from = Math.max(leftX, beatToX(firstPoint.beat));
            const to = Math.min(rightX, endX);
            for (let x = from; x < to; x += SAMPLE_STEP) {
                include(evaluateAutomationCurve({ ...segment, beat: xToBeat(x) }));
            }
            include(evaluateAutomationCurve({ ...segment, beat: xToBeat(to) }));
            // A step arrives at the old value, so the point's own value closes its vertical line.
            if (endX <= rightX) {
                include(secondPoint.value);
            }
            if (isSettled?.({ top, bottom })) {
                break;
            }
        }

        if (top > bottom) {
            return null;
        }
        return { top, bottom };
    };
