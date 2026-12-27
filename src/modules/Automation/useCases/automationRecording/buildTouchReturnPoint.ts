import { resolveBezierControls, subdivideBezierRightHalf } from '#/utils/automationCurve';

import { type AutomationPoint } from '../../models/Automation';
import { sampleStoredLaneCurve } from '../../services/sampleStoredLaneCurve';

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
    if (next === undefined) {
        return { beat: returnBeat, value: start.value, curve: 'linear', tension: 0 };
    }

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

    if (returnBeat > start.beat && start.curve !== 'linear' && start.curve !== 'step') {
        // Re-basing an exponential, s-curve, smooth or stairs segment on the
        // shortened span draws a different curve inside a region the gesture
        // never touched (#4078). Keep the lane's existing behavior there.
        return null;
    }

    const point: AutomationPoint = {
        beat: returnBeat,
        value: sampleStoredLaneCurve(lanePoints, start.value, returnBeat),
        curve: start.curve,
        tension: start.tension,
    };
    if (start.stairSteps !== undefined) {
        point.stairSteps = start.stairSteps;
    }
    return point;
}
