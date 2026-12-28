import { boundAutomationLaneValue } from '#/utils/automationLaneBound';

import { type AutomationLane, type AutomationPoint } from '../../models/Automation';
import { automationStore } from '../../stores/automationStore';
import { DEFAULT_BEAT_MERGE_EPSILON, batchAddAutomationPoints } from '../automation/batchAddAutomationPoints';
import { getAutomationLaneCeiling } from '../automation/getAutomationLaneCeiling';
import { mergeAutomationPointBatch } from '../automation/mergeAutomationPointBatch';
import { mergeAutomationPointBatchWithOrigins } from '../automation/mergeAutomationPointBatchWithOrigins';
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

type ExpectedGestureLane = {
    points: AutomationPoint[];
    origins: Array<number | null>;
};

function mergeGestureSamples(
    existing: readonly AutomationPoint[],
    thinned: readonly AutomationPoint[],
    throughBeat?: number,
    protectedIndices?: ReadonlySet<number>
): AutomationPoint[] | null {
    if (throughBeat === undefined) {
        return mergeAutomationPointBatch(existing, thinned, DEFAULT_BEAT_MERGE_EPSILON, { protectedIndices });
    }

    const tailIndex = existing.findIndex((point) => point.beat > throughBeat);
    if (tailIndex === -1) {
        return mergeAutomationPointBatch(existing, thinned, DEFAULT_BEAT_MERGE_EPSILON, { protectedIndices });
    }
    const mergedPrefix = mergeAutomationPointBatch(existing.slice(0, tailIndex), thinned, DEFAULT_BEAT_MERGE_EPSILON, {
        protectedIndices,
    });
    if (mergedPrefix === null) {
        return null;
    }
    return [...mergedPrefix, ...existing.slice(tailIndex)];
}

function mergeExpectedGestureSamples(
    existing: readonly AutomationPoint[],
    origins: readonly (number | null)[],
    thinned: readonly AutomationPoint[],
    throughBeat?: number
): ExpectedGestureLane | null {
    const merge = () =>
        mergeAutomationPointBatchWithOrigins(existing, origins, thinned, {
            mergeEpsilon: DEFAULT_BEAT_MERGE_EPSILON,
        }) ?? {
            points: [...existing],
            origins: [...origins],
        };
    if (throughBeat === undefined) {
        return merge();
    }

    const tailIndex = existing.findIndex((point) => point.beat > throughBeat);
    if (tailIndex === -1) {
        return merge();
    }
    const mergedPrefix = mergeAutomationPointBatchWithOrigins(
        existing.slice(0, tailIndex),
        origins.slice(0, tailIndex),
        thinned,
        { mergeEpsilon: DEFAULT_BEAT_MERGE_EPSILON }
    );
    if (mergedPrefix === null) {
        return null;
    }
    return {
        points: [...mergedPrefix.points, ...existing.slice(tailIndex)],
        origins: [...mergedPrefix.origins, ...origins.slice(tailIndex)],
    };
}

function expectedAfterGesture(
    session: RecordingSession,
    thinned: readonly AutomationPoint[],
    throughBeat?: number
): ExpectedGestureLane | undefined {
    const expected = session.gestureExpectedPoints;
    const origins = session.gestureExpectedBaselineIndices;
    if (expected === undefined || origins === undefined || origins.length !== expected.length) {
        return undefined;
    }
    return (
        mergeExpectedGestureSamples(expected, origins, thinned, throughBeat) ?? {
            points: [...expected],
            origins: [...origins],
        }
    );
}

function advanceGestureExpectation(session: RecordingSession, thinned: readonly AutomationPoint[]): void {
    if (session.touchGesture !== true) {
        return;
    }
    const expected = expectedAfterGesture(session, thinned);
    if (expected === undefined) {
        return;
    }
    session.gestureExpectedPoints = expected.points;
    session.gestureExpectedBaselineIndices = expected.origins;
}

function addThinnedPoints(
    laneId: string,
    thinned: AutomationPoint[],
    throughBeat: number,
    protectedIndices?: ReadonlySet<number>
): void {
    const state = automationStore.value;
    if (!state) {
        return;
    }
    automationStore.set({
        lanes: state.lanes.map((lane) => {
            if (lane.id !== laneId) {
                return lane;
            }
            const merged = mergeGestureSamples(lane.points, thinned, throughBeat, protectedIndices);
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

function expectedIndexByBaselineSlot(expected: ExpectedGestureLane): Map<number, number> {
    const bySlot = new Map<number, number>();
    for (const [expectedIndex, slot] of expected.origins.entries()) {
        if (slot !== null) {
            bySlot.set(slot, expectedIndex);
        }
    }
    return bySlot;
}

function availablePeerSlots(
    baseline: readonly AutomationPoint[],
    expected: ExpectedGestureLane,
    expectedBySlot: ReadonlyMap<number, number>,
    matchedExpected: ReadonlySet<number>
): Set<number> {
    const available = new Set<number>();
    for (const [slot, expectedIndex] of expectedBySlot) {
        const baselinePoint = baseline[slot];
        const expectedPoint = expected.points[expectedIndex];
        if (baselinePoint === undefined || expectedPoint === undefined) {
            continue;
        }
        if (!samePoint(expectedPoint, baselinePoint) || !matchedExpected.has(expectedIndex)) {
            available.add(slot);
        }
    }
    return available;
}

function findPeerBaselineSlot(
    peer: AutomationPoint,
    baseline: readonly AutomationPoint[],
    availableSlots: ReadonlySet<number>,
    usedSlots: ReadonlySet<number>
): number {
    for (const slot of availableSlots) {
        if (usedSlots.has(slot)) {
            continue;
        }
        const candidate = baseline[slot];
        if (candidate === undefined || candidate.beat !== peer.beat) {
            continue;
        }
        if (correlatesWithPeerEdit(peer, candidate)) {
            return slot;
        }
        if (peer.id === undefined && candidate.id === undefined) {
            return slot;
        }
    }
    for (const slot of availableSlots) {
        if (usedSlots.has(slot)) {
            continue;
        }
        const candidate = baseline[slot];
        if (candidate !== undefined && correlatesWithPeerEdit(peer, candidate)) {
            return slot;
        }
    }
    return -1;
}

type OldLaneDeletedSlotCheck = {
    expected: ExpectedGestureLane;
    expectedBySlot: ReadonlyMap<number, number>;
    matchedExpected: ReadonlySet<number>;
    peerEditedSlots: ReadonlySet<number>;
};

function deletedBaselineSlots(baseline: readonly AutomationPoint[], check: OldLaneDeletedSlotCheck): Set<number> {
    const deleted = new Set<number>();
    for (const [slot, expectedIndex] of check.expectedBySlot) {
        const baselinePoint = baseline[slot];
        const expectedPoint = check.expected.points[expectedIndex];
        if (baselinePoint === undefined || expectedPoint === undefined) {
            continue;
        }
        if (
            samePoint(expectedPoint, baselinePoint) &&
            !check.matchedExpected.has(expectedIndex) &&
            !check.peerEditedSlots.has(slot)
        ) {
            deleted.add(slot);
        }
    }
    return deleted;
}

type OldLanePlan = {
    baseline: readonly AutomationPoint[];
    expected: ExpectedGestureLane;
    actual: readonly AutomationPoint[];
    matchedExpected: ReadonlySet<number>;
    matchedActual: readonly boolean[];
    matchedActualExpectedIndex: readonly number[];
    expectedBySlot: ReadonlyMap<number, number>;
    peerEditedSlots: ReadonlySet<number>;
    peerSlotByActualIndex: ReadonlyMap<number, number>;
    deletedSlots: ReadonlySet<number>;
};

function planOldLaneReconciliation(
    baseline: readonly AutomationPoint[],
    expected: ExpectedGestureLane,
    actual: readonly AutomationPoint[]
): OldLanePlan {
    const matches = matchActualToExpected(actual, expected.points);
    const expectedBySlot = expectedIndexByBaselineSlot(expected);
    const availableSlots = availablePeerSlots(baseline, expected, expectedBySlot, matches.matchedExpected);
    const usedSlots = new Set<number>();
    const peerEditedSlots = new Set<number>();
    const peerSlotByActualIndex = new Map<number, number>();
    for (const [actualIndex, peer] of actual.entries()) {
        if (matches.matchedActual[actualIndex] === true) {
            continue;
        }
        const slot = findPeerBaselineSlot(peer, baseline, availableSlots, usedSlots);
        if (slot < 0) {
            continue;
        }
        usedSlots.add(slot);
        peerEditedSlots.add(slot);
        peerSlotByActualIndex.set(actualIndex, slot);
    }
    return {
        baseline,
        expected,
        actual,
        matchedExpected: matches.matchedExpected,
        matchedActual: matches.matchedActual,
        matchedActualExpectedIndex: matches.matchedExpectedIndex,
        expectedBySlot,
        peerEditedSlots,
        peerSlotByActualIndex,
        deletedSlots: deletedBaselineSlots(baseline, {
            expected,
            expectedBySlot,
            matchedExpected: matches.matchedExpected,
            peerEditedSlots,
        }),
    };
}

function protectedPeerActualIndices(plan: OldLanePlan): Set<number> {
    const protectedIndices = new Set<number>();
    for (const [actualIndex, peer] of plan.actual.entries()) {
        if (plan.matchedActual[actualIndex] === true) {
            continue;
        }
        const slot = plan.peerSlotByActualIndex.get(actualIndex);
        if (slot === undefined) {
            protectedIndices.add(actualIndex);
            continue;
        }
        const baselinePoint = plan.baseline[slot];
        if (baselinePoint === undefined || baselinePoint.beat !== peer.beat) {
            protectedIndices.add(actualIndex);
        }
    }
    return protectedIndices;
}

type OldLaneEvent = {
    point: AutomationPoint;
    anchor: number;
};

function actualOldLaneEvents(plan: OldLanePlan): OldLaneEvent[] {
    const events: OldLaneEvent[] = [];
    for (const [actualIndex, point] of plan.actual.entries()) {
        if (plan.matchedActual[actualIndex] !== true) {
            events.push({ point, anchor: actualIndex });
            continue;
        }
        const expectedIndex = plan.matchedActualExpectedIndex[actualIndex] ?? -1;
        const slot = expectedIndex >= 0 ? plan.expected.origins[expectedIndex] : null;
        if (slot === null || slot === undefined || plan.peerEditedSlots.has(slot)) {
            continue;
        }
        const baselinePoint = plan.baseline[slot];
        if (baselinePoint !== undefined) {
            events.push({ point: baselinePoint, anchor: actualIndex });
        }
    }
    return events;
}

function matchedExpectedToActual(plan: OldLanePlan): Map<number, number> {
    const byExpected = new Map<number, number>();
    for (const [actualIndex, expectedIndex] of plan.matchedActualExpectedIndex.entries()) {
        if (plan.matchedActual[actualIndex] === true && expectedIndex >= 0) {
            byExpected.set(expectedIndex, actualIndex);
        }
    }
    return byExpected;
}

function unmatchedExpectedAnchor(
    expectedIndex: number,
    expectedLength: number,
    matchedActualByExpected: ReadonlyMap<number, number>,
    actualLength: number
): number {
    for (let next = expectedIndex + 1; next < expectedLength; next += 1) {
        const actualIndex = matchedActualByExpected.get(next);
        if (actualIndex !== undefined) {
            return actualIndex - 0.5;
        }
    }
    for (let previous = expectedIndex - 1; previous >= 0; previous -= 1) {
        const actualIndex = matchedActualByExpected.get(previous);
        if (actualIndex !== undefined) {
            return actualIndex + 0.5;
        }
    }
    return actualLength + 0.5;
}

function unmatchedExpectedEvents(plan: OldLanePlan): OldLaneEvent[] {
    const matchedActualByExpected = matchedExpectedToActual(plan);
    const events: OldLaneEvent[] = [];
    for (let expectedIndex = 0; expectedIndex < plan.expected.points.length; expectedIndex += 1) {
        const slot = plan.expected.origins[expectedIndex];
        if (
            slot === null ||
            slot === undefined ||
            plan.matchedExpected.has(expectedIndex) ||
            plan.peerEditedSlots.has(slot) ||
            plan.deletedSlots.has(slot)
        ) {
            continue;
        }
        const baselinePoint = plan.baseline[slot];
        if (baselinePoint === undefined) {
            continue;
        }
        events.push({
            point: baselinePoint,
            anchor: unmatchedExpectedAnchor(
                expectedIndex,
                plan.expected.points.length,
                matchedActualByExpected,
                plan.actual.length
            ),
        });
    }
    return events;
}

function peerReconciledOldLane(plan: OldLanePlan): AutomationPoint[] {
    const events = [...actualOldLaneEvents(plan), ...unmatchedExpectedEvents(plan)];
    events.sort((left, right) => {
        const beatOrder = left.point.beat - right.point.beat;
        return beatOrder !== 0 ? beatOrder : left.anchor - right.anchor;
    });
    return events.map((event) => event.point);
}

type ReleasedGesturePlan = {
    oldLane: AutomationPoint[];
    protectedIndices: ReadonlySet<number>;
};

function planReleasedGesture(
    laneId: string,
    session: RecordingSession,
    thinned: readonly AutomationPoint[],
    returnBeat: number
): ReleasedGesturePlan | undefined {
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
    if (lane === undefined) {
        return undefined;
    }
    const expected = expectedAfterGesture(session, thinned, returnBeat);
    const baseline = session.gestureBaseline;
    if (expected === undefined || baseline === undefined) {
        return undefined;
    }

    const plan = planOldLaneReconciliation(baseline, expected, lane.points);
    return {
        oldLane: peerReconciledOldLane(plan),
        protectedIndices: protectedPeerActualIndices(plan),
    };
}

function restoreReleasedTail(laneId: string, returnBeat: number, oldLane: readonly AutomationPoint[]): void {
    const state = automationStore.value;
    const lane = state?.lanes.find((candidate) => candidate.id === laneId);
    if (state === undefined || lane === undefined) {
        return;
    }
    const actualTail = lane.points.filter((point) => point.beat > returnBeat);
    const reconciledTail = oldLane.filter((point) => point.beat > returnBeat);
    if (samePoints(actualTail, reconciledTail)) {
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

function addTouchReturnPoint(
    laneId: string,
    session: RecordingSession,
    thinned: readonly AutomationPoint[],
    oldLane: readonly AutomationPoint[] | undefined
): void {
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

    // The peer-reconciled pre-gesture lane was built before this release's
    // samples merged: peer edits/moves stay in their actual positions,
    // gesture-only points are removed, and displaced baseline slots return at
    // their original slot order. It already restored the tail and now anchors
    // the return point and guards.
    const reconciledLane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId) ?? lane;
    const baseline = oldLane ?? session.gestureBaseline ?? lane.points;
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
    let released: ReleasedGesturePlan | undefined;
    if (returnToCurve && session.touchGesture === true && lastThinned !== undefined) {
        released = planReleasedGesture(laneId, session, thinned, lastThinned.beat);
        // A release must not let the final sample claim a point after the
        // release beat, where the lane already belongs to the old curve again.
        addThinnedPoints(laneId, thinned, lastThinned.beat, released?.protectedIndices);
        if (released !== undefined) {
            restoreReleasedTail(laneId, lastThinned.beat, released.oldLane);
        }
    } else {
        batchAddAutomationPoints(laneId, thinned);
    }
    if (returnToCurve) {
        addTouchReturnPoint(laneId, session, thinned, released?.oldLane);
        session.gestureBaseline = undefined;
        session.gestureExpectedPoints = undefined;
        session.gestureExpectedBaselineIndices = undefined;
        session.touchGesture = undefined;
    } else {
        advanceGestureExpectation(session, thinned);
    }
    pendingPoints.set(key, []);
    pendingOwners.set(key, []);
}
