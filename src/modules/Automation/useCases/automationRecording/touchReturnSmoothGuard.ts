import { type AutomationPoint } from '../../models/Automation';

function wouldDisturbPrecedingSmooth(
    lanePoints: readonly AutomationPoint[],
    index: number,
    returnValue: number,
    terminalBaselineSmoothBeat: number | undefined
): boolean {
    const previous = lanePoints[index - 1];
    const lastBefore = lanePoints[index];
    if (
        previous === undefined ||
        previous.curve !== 'smooth' ||
        lastBefore === undefined ||
        previous.beat >= lastBefore.beat
    ) {
        return false;
    }
    if (previous.beat === terminalBaselineSmoothBeat) {
        return false;
    }
    const nextPointValue = lanePoints[index + 1]?.value ?? lastBefore.value;
    return returnValue !== nextPointValue;
}

function wouldDisturbFollowingSmooth(
    lanePoints: readonly AutomationPoint[],
    index: number,
    lastBeforeValue: number,
    returnValue: number
): boolean {
    const following = lanePoints[index + 1];
    const afterFollowing = lanePoints[index + 2];
    if (
        following === undefined ||
        following.curve !== 'smooth' ||
        afterFollowing === undefined ||
        following.beat >= afterFollowing.beat
    ) {
        return false;
    }
    return returnValue !== lastBeforeValue;
}

function wouldShadowSmoothAtInsertionBeat(
    lanePoints: readonly AutomationPoint[],
    index: number,
    lastBefore: AutomationPoint
): boolean {
    const following = lanePoints[index + 1];
    return lastBefore.curve === 'smooth' && following !== undefined && following.beat > lastBefore.beat;
}

function wouldReturnOwnSmoothSegmentReadPeer(
    lanePoints: readonly AutomationPoint[],
    returnPoint: AutomationPoint
): boolean {
    return returnPoint.curve === 'smooth' && lanePoints.some((point) => point.beat > returnPoint.beat);
}

/**
 * Whether inserting this return into the actual post-gesture lane would change
 * a live smooth segment's neighbour value. Smooth reads both neighbours, so:
 *  - a smooth segment ending at the last point before the return reads the
 *    point after that end (the return would replace it), and
 *  - a smooth segment starting at the first point after the return reads the
 *    point before its start (the return would replace it).
 * A smooth point that is itself the last point before the return would have its
 * outgoing segment cut or shadowed by the insertion.
 * A smooth point with no following segment reads no outgoing curve. The range
 * writer's guard uses the same value comparison. Extending past the lane's final
 * smooth point creates a new segment to the recorded sample; that segment has no
 * pre-gesture neighbour contract, so its terminal beat may be named to let the
 * return resume the old hold. Every other smooth segment stays guarded.
 */
export function wouldDisturbSmoothNeighbour(
    lanePoints: readonly AutomationPoint[],
    returnPoint: AutomationPoint,
    terminalBaselineSmoothBeat?: number
): boolean {
    if (wouldReturnOwnSmoothSegmentReadPeer(lanePoints, returnPoint)) {
        return true;
    }
    const index = lanePoints.findLastIndex((point) => point.beat <= returnPoint.beat);
    if (index < 0) {
        return false;
    }
    const lastBefore = lanePoints[index];
    if (lastBefore === undefined) {
        return false;
    }
    if (wouldShadowSmoothAtInsertionBeat(lanePoints, index, lastBefore)) {
        return true;
    }

    return (
        wouldDisturbPrecedingSmooth(lanePoints, index, returnPoint.value, terminalBaselineSmoothBeat) ||
        wouldDisturbFollowingSmooth(lanePoints, index, lastBefore.value, returnPoint.value)
    );
}
