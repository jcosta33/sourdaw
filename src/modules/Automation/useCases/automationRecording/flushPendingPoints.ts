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

function wouldLowerBezierCeiling(
    lane: AutomationLane,
    baseline: readonly AutomationPoint[],
    returnPoint: AutomationPoint
): boolean {
    const startIndex = baseline.findLastIndex((point) => point.beat <= returnPoint.beat);
    if (startIndex < 0) {
        return false;
    }
    const start = baseline[startIndex];
    const next = baseline[startIndex + 1];
    if (start?.curve !== 'bezier' || next === undefined) {
        return false;
    }

    const oldCeiling = segmentCeiling(lane, start.value, next.value);
    const laneIndex = lane.points.findLastIndex((point) => point.beat <= returnPoint.beat);
    const laneBefore = lane.points[laneIndex];
    const laneAfter = lane.points[laneIndex + 1];
    const afterValue = laneAfter?.value ?? laneBefore?.value ?? next.value;
    return segmentCeiling(lane, returnPoint.value, afterValue) < oldCeiling;
}

function canPlaceReturnPoint(
    lane: AutomationLane,
    baseline: readonly AutomationPoint[],
    returnPoint: AutomationPoint
): boolean {
    if (wouldRaiseSegmentCeiling(lane, returnPoint.beat, returnPoint.value)) {
        return false;
    }
    if (wouldLowerBezierCeiling(lane, baseline, returnPoint)) {
        return false;
    }
    const finalBaselinePoint = baseline.at(-1);
    const terminalBaselineSmoothBeat = finalBaselinePoint?.curve === 'smooth' ? finalBaselinePoint.beat : undefined;
    return !wouldDisturbSmoothNeighbour(lane.points, returnPoint, terminalBaselineSmoothBeat);
}

function sameControlPoint(left: AutomationPoint['cp1'], right: AutomationPoint['cp1']): boolean {
    return left?.x === right?.x && left?.y === right?.y;
}

function samePointShape(left: AutomationPoint, right: AutomationPoint): boolean {
    return (
        left.value === right.value &&
        left.curve === right.curve &&
        left.tension === right.tension &&
        left.stairSteps === right.stairSteps &&
        sameControlPoint(left.cp1, right.cp1) &&
        sameControlPoint(left.cp2, right.cp2)
    );
}

function samePoint(left: AutomationPoint, right: AutomationPoint): boolean {
    return left.beat === right.beat && left.id === right.id && samePointShape(left, right);
}

function samePoints(left: readonly AutomationPoint[], right: readonly AutomationPoint[]): boolean {
    return (
        left.length === right.length &&
        left.every((point, index) => {
            const other = right[index];
            return other !== undefined && samePoint(point, other);
        })
    );
}

function pointsByBeat(points: readonly AutomationPoint[]): Map<number, AutomationPoint[]> {
    const grouped = new Map<number, AutomationPoint[]>();
    for (const point of points) {
        const atBeat = grouped.get(point.beat);
        if (atBeat) {
            atBeat.push(point);
        } else {
            grouped.set(point.beat, [point]);
        }
    }
    return grouped;
}

function mergeGestureSamples(
    existing: readonly AutomationPoint[],
    thinned: readonly AutomationPoint[],
    throughBeat?: number
): AutomationPoint[] | null {
    if (throughBeat === undefined) {
        return mergeAutomationPointBatch(existing, thinned, DEFAULT_BEAT_MERGE_EPSILON);
    }

    const tailIndex = existing.findIndex((point) => point.beat > throughBeat);
    if (tailIndex === -1) {
        return mergeAutomationPointBatch(existing, thinned, DEFAULT_BEAT_MERGE_EPSILON);
    }
    const mergedPrefix = mergeAutomationPointBatch(existing.slice(0, tailIndex), thinned, DEFAULT_BEAT_MERGE_EPSILON);
    if (mergedPrefix === null) {
        return null;
    }
    return [...mergedPrefix, ...existing.slice(tailIndex)];
}

function expectedAfterGesture(
    session: RecordingSession,
    thinned: readonly AutomationPoint[],
    throughBeat?: number
): AutomationPoint[] | undefined {
    const expected = session.gestureExpectedPoints;
    if (expected === undefined) {
        return undefined;
    }
    return mergeGestureSamples(expected, thinned, throughBeat) ?? expected;
}

function advanceGestureExpectation(session: RecordingSession, thinned: readonly AutomationPoint[]): void {
    if (session.touchGesture !== true) {
        return;
    }
    session.gestureExpectedPoints = expectedAfterGesture(session, thinned);
}

function addThinnedPoints(laneId: string, thinned: AutomationPoint[], throughBeat: number): void {
    const state = automationStore.value;
    if (!state) {
        return;
    }
    automationStore.set({
        lanes: state.lanes.map((lane) => {
            if (lane.id !== laneId) {
                return lane;
            }
            const merged = mergeGestureSamples(lane.points, thinned, throughBeat);
            return merged === null ? lane : { ...lane, points: merged };
        }),
    });
}

function matchActualToExpected(
    actualAtBeat: readonly AutomationPoint[],
    expectedAtBeat: readonly AutomationPoint[]
): { matchedExpected: Set<number>; matchedActual: boolean[]; matchedExpectedIndex: number[] } {
    const matchedExpected = new Set<number>();
    const matchedExpectedIndex: number[] = [];
    const matchedActual = actualAtBeat.map((actualPoint) => {
        const expectedIndex = expectedAtBeat.findIndex(
            (candidate, index) => !matchedExpected.has(index) && samePoint(actualPoint, candidate)
        );
        if (expectedIndex === -1) {
            matchedExpectedIndex.push(-1);
            return false;
        }
        matchedExpected.add(expectedIndex);
        matchedExpectedIndex.push(expectedIndex);
        return true;
    });
    return { matchedExpected, matchedActual, matchedExpectedIndex };
}

function correlatesWithPeerEdit(peer: AutomationPoint, baseline: AutomationPoint): boolean {
    if (peer.id !== undefined && baseline.id !== undefined && peer.id === baseline.id) {
        return true;
    }
    if (peer.id === undefined && baseline.id === undefined) {
        // Without ids, an unchanged shape carries the slot across a move.
        return samePointShape(peer, baseline);
    }
    return peer.id !== baseline.id && peer.beat === baseline.beat && samePointShape(peer, baseline);
}

function missingBaselineSlotForPeer(
    peer: AutomationPoint,
    missingBaselineSlots: readonly AutomationPoint[],
    changed: ReadonlySet<AutomationPoint>
): AutomationPoint | undefined {
    const correlated = missingBaselineSlots.find(
        (candidate) => !changed.has(candidate) && correlatesWithPeerEdit(peer, candidate)
    );
    if (correlated !== undefined || peer.id !== undefined) {
        return correlated;
    }
    // An id-less same-beat value edit has no shape left to match; its beat and
    // order are the only identity left.
    return missingBaselineSlots.find(
        (candidate) => !changed.has(candidate) && candidate.id === undefined && candidate.beat === peer.beat
    );
}

function peerChangedBaselineSlots(
    actual: readonly AutomationPoint[],
    expected: readonly AutomationPoint[],
    baseline: readonly AutomationPoint[]
): Set<AutomationPoint> {
    const { matchedActual } = matchActualToExpected(actual, expected);
    const missingBaselineSlots = baseline.filter((slot) => !expected.some((candidate) => samePoint(slot, candidate)));
    const changed = new Set<AutomationPoint>();
    for (const [index, peer] of actual.entries()) {
        if (matchedActual[index] === true) {
            continue;
        }
        const slot = missingBaselineSlotForPeer(peer, missingBaselineSlots, changed);
        if (slot !== undefined) {
            changed.add(slot);
        }
    }
    return changed;
}

function baselineWithoutPeerRemovals(
    baselineAtBeat: readonly AutomationPoint[],
    expectedAtBeat: readonly AutomationPoint[],
    matchedExpected: ReadonlySet<number>,
    changedBaselineSlots: ReadonlySet<AutomationPoint>
): AutomationPoint[] {
    const remaining = [...baselineAtBeat];
    for (const [index, expectedPoint] of expectedAtBeat.entries()) {
        if (matchedExpected.has(index)) {
            continue;
        }
        const baselineIndex = remaining.findIndex((candidate) => samePoint(candidate, expectedPoint));
        if (baselineIndex !== -1) {
            remaining.splice(baselineIndex, 1);
        }
    }
    return remaining.filter((point) => !changedBaselineSlots.has(point));
}

function expectedBaselineAnchor(
    expectedPoint: AutomationPoint | undefined,
    baselineAtBeat: readonly AutomationPoint[]
): number {
    if (expectedPoint === undefined) {
        return -1;
    }
    return baselineAtBeat.findIndex((candidate) => samePoint(candidate, expectedPoint));
}

function peerBaselineAnchor(peer: AutomationPoint, baselineAtBeat: readonly AutomationPoint[]): number {
    return baselineAtBeat.findIndex((candidate) => correlatesWithPeerEdit(peer, candidate));
}

function appendBaselineSlotsBefore(
    reconciled: AutomationPoint[],
    emitted: Set<AutomationPoint>,
    baselineAtBeat: readonly AutomationPoint[],
    remaining: ReadonlySet<AutomationPoint>,
    beforeIndex: number
): void {
    for (const [index, point] of baselineAtBeat.entries()) {
        if (index >= beforeIndex) {
            return;
        }
        if (remaining.has(point) && !emitted.has(point)) {
            reconciled.push(point);
            emitted.add(point);
        }
    }
}

function appendPeerPoint(
    peer: AutomationPoint,
    reconciled: AutomationPoint[],
    emitted: Set<AutomationPoint>,
    baselineAtBeat: readonly AutomationPoint[],
    remaining: ReadonlySet<AutomationPoint>
): void {
    const anchor = peerBaselineAnchor(peer, baselineAtBeat);
    if (anchor >= 0) {
        appendBaselineSlotsBefore(reconciled, emitted, baselineAtBeat, remaining, anchor);
    }
    reconciled.push(peer);
}

function appendMatchedPoint(
    expectedIndex: number,
    expectedAtBeat: readonly AutomationPoint[],
    reconciled: AutomationPoint[],
    emitted: Set<AutomationPoint>,
    baselineAtBeat: readonly AutomationPoint[],
    remaining: ReadonlySet<AutomationPoint>
): void {
    const expectedPoint = expectedIndex >= 0 ? expectedAtBeat[expectedIndex] : undefined;
    const anchor = expectedBaselineAnchor(expectedPoint, baselineAtBeat);
    if (anchor < 0) {
        return;
    }
    const baselinePoint = baselineAtBeat[anchor];
    if (baselinePoint === undefined || !remaining.has(baselinePoint) || emitted.has(baselinePoint)) {
        return;
    }
    appendBaselineSlotsBefore(reconciled, emitted, baselineAtBeat, remaining, anchor);
    reconciled.push(baselinePoint);
    emitted.add(baselinePoint);
}

function reconcilePointsAtBeat(
    actualAtBeat: readonly AutomationPoint[],
    expectedAtBeat: readonly AutomationPoint[],
    baselineAtBeat: readonly AutomationPoint[],
    changedBaselineSlots: ReadonlySet<AutomationPoint>
): AutomationPoint[] {
    const { matchedExpected, matchedActual, matchedExpectedIndex } = matchActualToExpected(
        actualAtBeat,
        expectedAtBeat
    );
    const baselineRemaining = baselineWithoutPeerRemovals(
        baselineAtBeat,
        expectedAtBeat,
        matchedExpected,
        changedBaselineSlots
    );
    if (samePoints(actualAtBeat, expectedAtBeat)) {
        return [...baselineRemaining];
    }

    // Walk the actual beat order, replacing matched gesture points with their
    // baseline slots, inserting missing baseline slots at their baseline
    // anchors, and keeping peer points where the peer put them.
    const remaining = new Set(baselineRemaining);
    const emitted = new Set<AutomationPoint>();
    const reconciled: AutomationPoint[] = [];
    for (const [index, actualPoint] of actualAtBeat.entries()) {
        if (matchedActual[index] === true) {
            appendMatchedPoint(
                matchedExpectedIndex[index] ?? -1,
                expectedAtBeat,
                reconciled,
                emitted,
                baselineAtBeat,
                remaining
            );
        } else {
            appendPeerPoint(actualPoint, reconciled, emitted, baselineAtBeat, remaining);
        }
    }
    appendBaselineSlotsBefore(reconciled, emitted, baselineAtBeat, remaining, baselineAtBeat.length);
    return reconciled;
}

function reconcileGestureTail(
    session: RecordingSession,
    lane: AutomationLane,
    thinned: readonly AutomationPoint[],
    returnBeat: number
): void {
    const expected = expectedAfterGesture(session, thinned, returnBeat);
    const baseline = session.gestureBaseline;
    if (expected === undefined || baseline === undefined) {
        return;
    }

    const actualTail = lane.points.filter((point) => point.beat > returnBeat);
    const expectedTail = expected.filter((point) => point.beat > returnBeat);
    const baselineTail = baseline.filter((point) => point.beat > returnBeat);
    const actualByBeat = pointsByBeat(actualTail);
    const expectedByBeat = pointsByBeat(expectedTail);
    const baselineByBeat = pointsByBeat(baselineTail);
    const changedBaselineSlots = peerChangedBaselineSlots(lane.points, expected, baseline);
    const tailBeats = new Set([...actualByBeat.keys(), ...expectedByBeat.keys(), ...baselineByBeat.keys()]);

    const reconciledTail: AutomationPoint[] = [];
    for (const beat of [...tailBeats].sort((left, right) => left - right)) {
        const actualAtBeat = actualByBeat.get(beat) ?? [];
        const expectedAtBeat = expectedByBeat.get(beat) ?? [];
        reconciledTail.push(
            ...reconcilePointsAtBeat(actualAtBeat, expectedAtBeat, baselineByBeat.get(beat) ?? [], changedBaselineSlots)
        );
    }
    if (samePoints(actualTail, reconciledTail)) {
        return;
    }

    const state = automationStore.value;
    if (!state) {
        return;
    }
    automationStore.set({
        lanes: state.lanes.map((candidate) => {
            if (candidate.id !== lane.id) {
                return candidate;
            }
            return {
                ...candidate,
                points: [...candidate.points.filter((point) => point.beat <= returnBeat), ...reconciledTail],
            };
        }),
    });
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

    // The token returned by this gesture's earlier laps is replaced by the
    // baseline tail only where the lane still matches what the gesture alone
    // produced. A difference at a beat is someone else's newer edit and is kept.
    reconcileGestureTail(session, lane, thinned, lastThinned.beat);
    const reconciledLane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId) ?? lane;
    const baseline = session.gestureBaseline ?? lane.points;
    const returnPoint = buildTouchReturnPoint(baseline, lastThinned.beat);
    if (returnPoint !== null && canPlaceReturnPoint(reconciledLane, baseline, returnPoint)) {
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
    const lastThinned = thinned[thinned.length - 1];
    if (returnToCurve && session.touchGesture === true && lastThinned !== undefined) {
        // A release must not let the final sample claim a point after the
        // release beat, where the lane already belongs to the old curve again.
        addThinnedPoints(laneId, thinned, lastThinned.beat);
    } else {
        batchAddAutomationPoints(laneId, thinned);
    }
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
