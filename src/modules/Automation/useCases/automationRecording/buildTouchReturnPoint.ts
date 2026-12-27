import { resolveBezierControls, subdivideBezierRightHalf } from '#/utils/automationCurve';

import { type AutomationPoint } from '../../models/Automation';
import { sampleStoredLaneCurve } from '../../services/sampleStoredLaneCurve';

function pointWithShape(start: AutomationPoint, beat: number, value: number): AutomationPoint {
    const point: AutomationPoint = { beat, value, curve: start.curve, tension: start.tension };
    if (start.stairSteps !== undefined) {
        point.stairSteps = start.stairSteps;
    }
    if (start.cp1 !== undefined) {
        point.cp1 = { x: start.cp1.x, y: start.cp1.y };
    }
    if (start.cp2 !== undefined) {
        point.cp2 = { x: start.cp2.x, y: start.cp2.y };
    }
    return point;
}

function continueInsideSegment(
    lanePoints: readonly AutomationPoint[],
    start: AutomationPoint,
    next: AutomationPoint,
    returnBeat: number
): AutomationPoint | null {
    if (start.curve === 'bezier') {
        const controls = resolveBezierControls({ firstPoint: start, secondPoint: next });
        const cutFraction = (returnBeat - start.beat) / (next.beat - start.beat);
        const rightHalf = subdivideBezierRightHalf({
            ...controls,
            y0: start.value,
            y3: next.value,
            cutFraction,
        });
        return {
            beat: returnBeat,
            value: rightHalf.yAtCut,
            curve: 'bezier',
            tension: start.tension,
            cp1: rightHalf.cp1,
            cp2: rightHalf.cp2,
        };
    }

    if (start.curve !== 'linear' && start.curve !== 'step') {
        // Re-basing an exponential, s-curve, smooth or stairs segment on the
        // shortened span draws a different curve inside a region the gesture
        // never touched (#4078). Keep the lane's existing behavior there.
        return null;
    }

    return pointWithShape(start, returnBeat, sampleStoredLaneCurve(lanePoints, start.value, returnBeat));
}

type ReturnSegment = {
    lanePoints: readonly AutomationPoint[];
    start: AutomationPoint;
    next: AutomationPoint | undefined;
    returnBeat: number;
};

function returnFromSegment({ lanePoints, start, next, returnBeat }: ReturnSegment): AutomationPoint | null {
    if (start.curve === 'smooth') {
        return null;
    }

    let candidate: AutomationPoint;
    if (returnBeat === start.beat) {
        candidate = pointWithShape(start, returnBeat, start.value);
    } else if (next === undefined) {
        candidate = { beat: returnBeat, value: start.value, curve: 'linear', tension: 0 };
    } else {
        const continued = continueInsideSegment(lanePoints, start, next, returnBeat);
        if (continued === null) {
            return null;
        }
        candidate = continued;
    }

    return candidate;
}

/**
 * Whether inserting this return into the actual post-gesture lane would change
 * a live smooth segment's neighbour value. Smooth reads both neighbours, so:
 *  - a smooth segment ending at the last point before the return reads the
 *    point after that end (the return would replace it), and
 *  - a smooth segment starting at the first point after the return reads the
 *    point before its start (the return would replace it).
 * A smooth point with no following segment reads no outgoing curve. The range
 * writer's guard uses the same value comparison.
 */
export function wouldDisturbSmoothNeighbour(
    lanePoints: readonly AutomationPoint[],
    returnPoint: AutomationPoint
): boolean {
    const index = lanePoints.findLastIndex((point) => point.beat <= returnPoint.beat);
    if (index < 0) {
        return false;
    }
    const lastBefore = lanePoints[index];
    if (lastBefore === undefined) {
        return false;
    }

    const beforeThat = lanePoints[index - 1];
    if (beforeThat?.curve === 'smooth') {
        const nextPointValue = lanePoints[index + 1]?.value ?? lastBefore.value;
        if (returnPoint.value !== nextPointValue) {
            return true;
        }
    }

    const following = lanePoints[index + 1];
    if (following?.curve === 'smooth' && lanePoints[index + 2] !== undefined) {
        return returnPoint.value !== lastBefore.value;
    }
    return false;
}

/**
 * The point that hands a Touch-released lane back to the curve it drew before
 * the gesture. Without it the last captured point — which carries the generic
 * `linear` shape of a recorded sample — owns the segment to the next old point
 * and redraws a hold or ramp the gesture never touched.
 *
 * The point shares the last captured beat, after the recorded point in the
 * lane's tied-point order, so the recorded ride is kept and the lane steps
 * back to the old value there. The old segment's shape continues from it:
 * `linear` and `step` are exact (a line re-anchored on its own value is the
 * same line; a step holds the value its old point held), and `bezier` carries
 * the de Casteljau right half, the same exact-continuation law the clip split
 * uses. The other shaped families are a function of the segment fraction, so
 * re-basing the remaining span cannot reproduce their interior shape exactly
 * (#4078); no return point is invented inside their segment.
 *
 * Beat before the first old point holds that point's value, so the return
 * point draws a flat segment up to it; past the last old point it holds the
 * last value. A lane with no points has no old curve to return to.
 */
export function buildTouchReturnPoint(
    lanePoints: readonly AutomationPoint[],
    returnBeat: number
): AutomationPoint | null {
    const first = lanePoints[0];
    if (first === undefined) {
        return null;
    }

    const segmentIndex = lanePoints.findLastIndex((point) => point.beat <= returnBeat);
    if (segmentIndex < 0) {
        return { beat: returnBeat, value: first.value, curve: 'linear', tension: 0 };
    }

    const start = lanePoints[segmentIndex];
    if (start === undefined) {
        return null;
    }
    const next = lanePoints[segmentIndex + 1];
    return returnFromSegment({ lanePoints, start, next, returnBeat });
}
