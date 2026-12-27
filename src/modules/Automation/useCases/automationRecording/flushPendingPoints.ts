import { boundAutomationLaneValue } from '#/utils/automationLaneBound';

import { type AutomationLane, type AutomationPoint } from '../../models/Automation';
import { automationStore } from '../../stores/automationStore';
import { DEFAULT_BEAT_MERGE_EPSILON, batchAddAutomationPoints } from '../automation/batchAddAutomationPoints';
import { getAutomationLaneCeiling } from '../automation/getAutomationLaneCeiling';
import { mergeAutomationPointBatch } from '../automation/mergeAutomationPointBatch';
import { simplifyGesturePoints } from '../automation/simplifyGesturePoints';

import { buildTouchReturnPoint } from './buildTouchReturnPoint';
import { captureLaneBaseline } from './captureLaneBaseline';
import { findLaneId } from './findLaneId';
import { type RecordingSession, activeRecording, pendingOwners, pendingPoints } from './recordingSessionState';
import { wouldDisturbSmoothNeighbour } from './touchReturnSmoothGuard';

function segmentCeiling(lane: AutomationLane, firstValue: number, secondValue: number): number {
    return boundAutomationLaneValue({
        value: Number.POSITIVE_INFINITY,
        declaredMin: lane.minValue,
        declaredMax: lane.maxValue,
        derivedCeiling: getAutomationLaneCeiling(lane),
        segmentFirstValue: firstValue,
        segmentSecondValue: secondValue,
    });
}

function wouldRaiseSegmentCeiling(lane: AutomationLane, returnBeat: number, returnValue: number): boolean {
    const beforeIndex = lane.points.findLastIndex((point) => point.beat <= returnBeat);
    if (beforeIndex < 0) {
        return false;
    }
    const before = lane.points[beforeIndex];
    if (before === undefined) {
        return false;
    }
    const after = lane.points[beforeIndex + 1];
    const afterValue = after?.value ?? before.value;
    return segmentCeiling(lane, returnValue, afterValue) > segmentCeiling(lane, before.value, afterValue);
}

function canPlaceReturnPoint(lane: AutomationLane, returnPoint: AutomationPoint): boolean {
    if (wouldRaiseSegmentCeiling(lane, returnPoint.beat, returnPoint.value)) {
        return false;
    }
    return !wouldDisturbSmoothNeighbour(lane.points, returnPoint);
}

function sameControlPoint(left: AutomationPoint['cp1'], right: AutomationPoint['cp1']): boolean {
    return left?.x === right?.x && left?.y === right?.y;
}

function samePoint(left: AutomationPoint, right: AutomationPoint): boolean {
    return (
        left.beat === right.beat &&
        left.id === right.id &&
        left.value === right.value &&
        left.curve === right.curve &&
        left.tension === right.tension &&
        left.stairSteps === right.stairSteps &&
        sameControlPoint(left.cp1, right.cp1) &&
        sameControlPoint(left.cp2, right.cp2)
    );
}

function sameTail(
    actual: readonly AutomationPoint[],
    expected: readonly AutomationPoint[],
    returnBeat: number
): boolean {
    const actualTail = actual.filter((point) => point.beat > returnBeat);
    const expectedTail = expected.filter((point) => point.beat > returnBeat);
    return (
        actualTail.length === expectedTail.length &&
        actualTail.every((point, index) => {
            const expectedPoint = expectedTail[index];
            return expectedPoint !== undefined && samePoint(point, expectedPoint);
        })
    );
}

function expectedAfterGesture(
    session: RecordingSession,
    thinned: readonly AutomationPoint[]
): AutomationPoint[] | undefined {
    const expected = session.gestureExpectedPoints;
    if (expected === undefined) {
        return undefined;
    }
    return mergeAutomationPointBatch(expected, thinned, DEFAULT_BEAT_MERGE_EPSILON) ?? expected;
}

function advanceGestureExpectation(session: RecordingSession, thinned: readonly AutomationPoint[]): void {
    if (session.touchGesture !== true) {
        return;
    }
    session.gestureExpectedPoints = expectedAfterGesture(session, thinned);
}

function restoreBaselineTail(laneId: string, baseline: readonly AutomationPoint[], returnBeat: number): void {
    const state = automationStore.value;
    if (!state) {
        return;
    }
    automationStore.set({
        lanes: state.lanes.map((lane) => {
            if (lane.id !== laneId) {
                return lane;
            }
            return {
                ...lane,
                points: [
                    ...lane.points.filter((point) => point.beat <= returnBeat),
                    ...baseline.filter((point) => point.beat > returnBeat),
                ],
            };
        }),
    });
}

function reconcileLoopTail(
    session: RecordingSession,
    lane: AutomationLane,
    thinned: readonly AutomationPoint[],
    returnBeat: number
): void {
    if (!session.touchSpannedLoop) {
        return;
    }
    const expected = expectedAfterGesture(session, thinned);
    if (expected !== undefined && sameTail(lane.points, expected, returnBeat)) {
        restoreBaselineTail(lane.id, session.gestureBaseline ?? lane.points, returnBeat);
    }
    session.touchSpannedLoop = false;
}

function addTouchReturnPoint(laneId: string, session: RecordingSession, thinned: readonly AutomationPoint[]): void {
    if (session.touchGesture !== true) {
        return;
    }
    const lastThinned = thinned[thinned.length - 1];
    if (lastThinned === undefined) {
        return;
    }
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
    if (!lane) {
        return;
    }

    // Restore only if the tail is still exactly what this gesture's own earlier
    // laps produced. Someone else's edit is newer than the pre-gesture baseline
    // and must not be replaced by it.
    reconcileLoopTail(session, lane, thinned, lastThinned.beat);
    const reconciledLane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId) ?? lane;
    const baseline = session.gestureBaseline ?? lane.points;
    const returnPoint = buildTouchReturnPoint(baseline, lastThinned.beat);
    if (returnPoint !== null && canPlaceReturnPoint(reconciledLane, returnPoint)) {
        // Zero merge epsilon: the return point is the hard step back to the old
        // curve at the last captured beat. It must follow that recorded point in
        // the tied-point order, not replace it.
        batchAddAutomationPoints(laneId, [returnPoint], 0);
    }
}

export function flushPendingPoints(key: string, returnToCurve = false): void {
    const points = pendingPoints.get(key);
    const session = activeRecording.get(key);
    if (!points || points.length === 0 || !session) {
        return;
    }

    const laneId = findLaneId(session.trackId, session.parameterId);
    if (!laneId) {
        return;
    }

    // A touch release flushes here, mid-session. Take the lane's pre-session
    // baseline before the write lands, or the undo entry built at stop has
    // nothing to diff against and the whole released pass goes unrecorded.
    captureLaneBaseline(laneId);

    // Thin the recorded gesture on flush with the single shared RDP so a
    // full-rate fader/MIDI ride does not persist raw into project truth, the
    // undo entry, and CRDT history. Endpoints preserved exactly; shape unchanged
    // (count only).
    const thinned = simplifyGesturePoints(points);
    // Touch never holds what it rode: once the gesture is released (or the
    // transport stops while it is still held) the lane must draw the old
    // curve again rather than let the last captured point's linear shape
    // redraw the untouched segment to the next old point.
    batchAddAutomationPoints(laneId, thinned);
    if (returnToCurve) {
        addTouchReturnPoint(laneId, session, thinned);
        session.gestureBaseline = undefined;
        session.gestureExpectedPoints = undefined;
        session.touchGesture = undefined;
    } else {
        advanceGestureExpectation(session, thinned);
    }
    pendingPoints.set(key, []);
    pendingOwners.set(key, []);
}
