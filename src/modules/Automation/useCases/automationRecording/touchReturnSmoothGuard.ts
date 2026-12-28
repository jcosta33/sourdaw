import { type AutomationPoint } from '../../models/Automation';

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
    if (beforeThat?.curve === 'smooth' && beforeThat.beat < lastBefore.beat) {
        const nextPointValue = lanePoints[index + 1]?.value ?? lastBefore.value;
        if (returnPoint.value !== nextPointValue) {
            return true;
        }
    }

    const following = lanePoints[index + 1];
    const afterFollowing = lanePoints[index + 2];
    if (following?.curve === 'smooth' && afterFollowing !== undefined && following.beat < afterFollowing.beat) {
        return returnPoint.value !== lastBefore.value;
    }
    return false;
}
