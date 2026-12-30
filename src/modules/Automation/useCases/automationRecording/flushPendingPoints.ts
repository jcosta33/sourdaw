import { boundAutomationLaneValue } from '#/utils/automationLaneBound';

import { type AutomationLane, type AutomationPoint } from '../../models/Automation';
import { automationStore } from '../../stores/automationStore';
import { DEFAULT_BEAT_MERGE_EPSILON } from '../automation/batchAddAutomationPoints';
import { getAutomationLaneCeiling } from '../automation/getAutomationLaneCeiling';
import { mergeAutomationPointBatch } from '../automation/mergeAutomationPointBatch';
import { mergeAutomationPointBatchWithOrigins } from '../automation/mergeAutomationPointBatchWithOrigins';
import { simplifyGesturePoints } from '../automation/simplifyGesturePoints';

import { buildTouchReturnPoint } from './buildTouchReturnPoint';
import { captureLaneBaseline } from './captureLaneBaseline';
import { findRecordingLaneId } from './findRecordingLaneId';
import {
    type GesturePointProvenance,
    type RecordingSession,
    activeRecording,
    pendingOwners,
    pendingPoints,
} from './recordingSessionState';
import { retireRecordingSession } from './retireRecordingSession';
import { wouldDisturbSmoothNeighbour } from './touchReturnSmoothGuard';
import { recordOrdinaryAutomationWrite } from './writePassCompBaselines';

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

type GestureLane = {
    points: AutomationPoint[];
    origins: GesturePointProvenance[];
};

function matchActualToSnapshot(
    actualAtBeat: readonly AutomationPoint[],
    snapshotAtBeat: readonly AutomationPoint[]
): { matchedSnapshot: Set<number>; matchedActual: boolean[]; matchedSnapshotIndex: number[] } {
    const matchedSnapshot = new Set<number>();
    const matchedActual: boolean[] = [];
    const matchedSnapshotIndex: number[] = [];
    for (const actualPoint of actualAtBeat) {
        const snapshotIndex = snapshotAtBeat.findIndex(
            (candidate, index) => !matchedSnapshot.has(index) && samePoint(actualPoint, candidate)
        );
        if (snapshotIndex === -1) {
            matchedActual.push(false);
            matchedSnapshotIndex.push(-1);
            continue;
        }
        matchedSnapshot.add(snapshotIndex);
        matchedActual.push(true);
        matchedSnapshotIndex.push(snapshotIndex);
    }
    return { matchedSnapshot, matchedActual, matchedSnapshotIndex };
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

function availablePeerSlots(
    baselineLength: number,
    snapshot: GestureLane,
    matchedSnapshot: ReadonlySet<number>
): Set<number> {
    const occupied = new Set<number>();
    for (const [snapshotIndex, origin] of snapshot.origins.entries()) {
        if (origin.baselineSlot === null || origin.kind === 'gesture') {
            continue;
        }
        if (matchedSnapshot.has(snapshotIndex)) {
            occupied.add(origin.baselineSlot);
        }
    }

    const available = new Set<number>();
    for (let slot = 0; slot < baselineLength; slot += 1) {
        if (!occupied.has(slot)) {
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

/**
 * Attach provenance to the live lane by matching it against the last snapshot
 * produced by an actual merge. Unchanged points inherit their snapshot
 * provenance; every unmatched live point is peer-owned, with a baseline slot
 * only when it correlates with an old point. A peer-deleted old point is not
 * in the live lane, so no later gesture sample can claim its slot here.
 */
function annotateGestureLane(
    snapshot: GestureLane,
    actual: readonly AutomationPoint[],
    baseline: readonly AutomationPoint[]
): GestureLane {
    if (snapshot.origins.length !== snapshot.points.length) {
        throw new Error('gesture snapshot origins must align with its points');
    }
    const matches = matchActualToSnapshot(actual, snapshot.points);
    const availableSlots = availablePeerSlots(baseline.length, snapshot, matches.matchedSnapshot);
    const usedSlots = new Set<number>();
    const origins: GesturePointProvenance[] = [];
    for (const [actualIndex, point] of actual.entries()) {
        const snapshotIndex = matches.matchedSnapshotIndex[actualIndex] ?? -1;
        if (matches.matchedActual[actualIndex] === true && snapshotIndex >= 0) {
            const origin = snapshot.origins[snapshotIndex];
            if (origin === undefined) {
                throw new Error('matched gesture snapshot point has no origin');
            }
            origins.push(origin);
            continue;
        }

        const slot = findPeerBaselineSlot(point, baseline, availableSlots, usedSlots);
        if (slot >= 0) {
            usedSlots.add(slot);
            origins.push({ kind: 'peer', baselineSlot: slot });
            continue;
        }
        origins.push({ kind: 'peer', baselineSlot: null });
    }
    return { points: [...actual], origins };
}

function mergeGestureSamples(
    existing: readonly AutomationPoint[],
    origins: readonly GesturePointProvenance[],
    thinned: readonly AutomationPoint[],
    protectedIndices: ReadonlySet<number>
): GestureLane | null {
    const merged = mergeAutomationPointBatchWithOrigins(existing, origins, thinned, {
        mergeEpsilon: DEFAULT_BEAT_MERGE_EPSILON,
        protectedIndices,
        incomingOrigin: (claimedOrigin): GesturePointProvenance => {
            if (claimedOrigin === undefined || claimedOrigin.kind === 'peer') {
                return { kind: 'gesture', baselineSlot: null };
            }
            return { kind: 'gesture', baselineSlot: claimedOrigin.baselineSlot };
        },
    });
    if (merged === null) {
        return null;
    }
    return { points: merged.points, origins: merged.origins };
}

function protectedPeerIndices(lane: GestureLane): Set<number> {
    const protectedIndices = new Set<number>();
    for (const [index, origin] of lane.origins.entries()) {
        if (origin.kind === 'peer') {
            protectedIndices.add(index);
        }
    }
    return protectedIndices;
}

/**
 * Merge the current gesture samples into a provenance-annotated snapshot.
 * `throughBeat` keeps the release's samples from claiming points after its
 * beat, where the lane already belongs to the old curve again.
 */
function mergeGestureLane(
    lane: GestureLane,
    thinned: readonly AutomationPoint[],
    throughBeat?: number
): GestureLane | null {
    const protectedIndices = protectedPeerIndices(lane);
    if (throughBeat === undefined) {
        return mergeGestureSamples(lane.points, lane.origins, thinned, protectedIndices);
    }

    const tailIndex = lane.points.findIndex((point) => point.beat > throughBeat);
    if (tailIndex === -1) {
        return mergeGestureSamples(lane.points, lane.origins, thinned, protectedIndices);
    }
    const mergedPrefix = mergeGestureSamples(
        lane.points.slice(0, tailIndex),
        lane.origins.slice(0, tailIndex),
        thinned,
        protectedIndices
    );
    if (mergedPrefix === null) {
        return null;
    }
    return {
        points: [...mergedPrefix.points, ...lane.points.slice(tailIndex)],
        origins: [...mergedPrefix.origins, ...lane.origins.slice(tailIndex)],
    };
}

type OldLaneEvent = {
    point: AutomationPoint;
    anchor: number;
    baselineSlot: number | null;
    surviving: boolean;
};

type SlotOldLaneEvent = OldLaneEvent & { baselineSlot: number };

/**
 * Order tied events by their baseline provenance, not by a gesture carrier's
 * current live index: a carrier that moved past a surviving tied point must not
 * invert the old lane's order. Peer-only points have no baseline slot, so they
 * keep their live anchor order relative to the surviving slot events; restored
 * old points remain in baseline-slot order around them.
 */
function orderTiedOldLaneEvents(events: readonly OldLaneEvent[]): OldLaneEvent[] {
    const slotEvents = events
        .filter((event): event is SlotOldLaneEvent => event.baselineSlot !== null)
        .sort((left, right) => left.baselineSlot - right.baselineSlot || left.anchor - right.anchor);
    const anchorEvents = events
        .filter((event) => event.baselineSlot === null)
        .sort((left, right) => left.anchor - right.anchor);
    const survivingSlotEvents = slotEvents
        .map((event, index) => ({ event, index }))
        .filter(({ event }) => event.surviving);
    const ordered: OldLaneEvent[] = [...slotEvents];
    for (const [index, event] of anchorEvents.entries()) {
        let insertionIndex = slotEvents.length;
        const nextSurvivor = survivingSlotEvents.find(({ event: survivor }) => survivor.anchor > event.anchor);
        if (nextSurvivor !== undefined) {
            insertionIndex = nextSurvivor.index;
        } else {
            for (const candidate of survivingSlotEvents) {
                if (candidate.event.anchor < event.anchor) {
                    insertionIndex = candidate.index + 1;
                }
            }
        }
        ordered.splice(insertionIndex + index, 0, event);
    }
    return ordered;
}

function orderOldLaneEvents(events: readonly OldLaneEvent[]): OldLaneEvent[] {
    const byBeat = [...events].sort((left, right) => left.point.beat - right.point.beat);
    const ordered: OldLaneEvent[] = [];
    let index = 0;
    while (index < byBeat.length) {
        const beat = byBeat[index]?.point.beat;
        if (beat === undefined) {
            break;
        }
        const tied: OldLaneEvent[] = [];
        while (index < byBeat.length) {
            const event = byBeat[index];
            if (event === undefined || event.point.beat !== beat) {
                break;
            }
            tied.push(event);
            index += 1;
        }
        ordered.push(...orderTiedOldLaneEvents(tied));
    }
    return ordered;
}

/**
 * Rebuild the pre-gesture lane from what actually survived in the live lane.
 * A non-gesture point is the peer's current value at that baseline slot. A
 * gesture point restores its claimed baseline slot only while no non-gesture
 * point already represents that slot; a peer deletion leaves no gesture claim
 * behind, so the deleted slot cannot be resurrected at release.
 */
function reconciledOldLane(lane: GestureLane, baseline: readonly AutomationPoint[]): AutomationPoint[] {
    const oldSlotPresent = new Set<number>();
    for (const origin of lane.origins) {
        if (origin.kind !== 'gesture' && origin.baselineSlot !== null) {
            oldSlotPresent.add(origin.baselineSlot);
        }
    }

    const restoredSlots = new Set<number>();
    const events: OldLaneEvent[] = [];
    for (const [actualIndex, point] of lane.points.entries()) {
        const origin = lane.origins[actualIndex];
        if (origin === undefined) {
            throw new Error('gesture point has no origin');
        }
        if (origin.kind !== 'gesture') {
            events.push({ point, anchor: actualIndex, baselineSlot: origin.baselineSlot, surviving: true });
            continue;
        }
        const slot = origin.baselineSlot;
        if (slot === null || oldSlotPresent.has(slot)) {
            continue;
        }
        if (restoredSlots.has(slot)) {
            continue;
        }
        const baselinePoint = baseline[slot];
        if (baselinePoint === undefined) {
            continue;
        }
        restoredSlots.add(slot);
        events.push({ point: baselinePoint, anchor: actualIndex, baselineSlot: slot, surviving: false });
    }
    return orderOldLaneEvents(events).map((event) => event.point);
}

type ReleasedGesturePlan = {
    oldLane: AutomationPoint[];
    actual: GestureLane;
};

type AppliedReleasedGesture = ReleasedGesturePlan & { restoredBoundary: boolean };

function planReleasedGesture(laneId: string, session: RecordingSession): ReleasedGesturePlan | undefined {
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
    const snapshot = session.gestureLaneSnapshot;
    const baseline = session.gestureBaseline;
    if (lane === undefined || snapshot === undefined || baseline === undefined) {
        return undefined;
    }
    const actual = annotateGestureLane(snapshot, lane.points, baseline);
    return {
        oldLane: reconciledOldLane(actual, baseline),
        actual,
    };
}

function replaceLanePoints(laneId: string, points: AutomationPoint[]): void {
    const state = automationStore.value;
    const before = state?.lanes.find((lane) => lane.id === laneId);
    if (!state || !before) {
        return;
    }
    automationStore.set({
        lanes: state.lanes.map((lane) => (lane.id === laneId ? { ...lane, points } : lane)),
    });
    recordOrdinaryAutomationWrite(before, points);
}

function mergeRecordedPoints(
    laneId: string,
    points: AutomationPoint[],
    mergeEpsilon = DEFAULT_BEAT_MERGE_EPSILON
): void {
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
    if (!lane) {
        return;
    }
    const merged = mergeAutomationPointBatch(lane.points, points, mergeEpsilon);
    if (merged !== null) {
        replaceLanePoints(laneId, merged);
    }
}

/**
 * A Touch gesture can begin before its lane exists. Its samples stay buffered
 * until a flush finds the lane; at that first success every point already in
 * the lane becomes peer-protected old material, so the gesture cannot claim,
 * move, or overwrite it. That lane snapshot is also the gesture's return
 * baseline. An established baseline is never re-captured, so later peer work
 * keeps using the normal actual-claim provenance path.
 */
function prepareTouchGestureBaseline(laneId: string, session: RecordingSession): boolean {
    if (session.touchGesture !== true) {
        return true;
    }
    if (session.gestureBaseline !== undefined || session.gestureLaneSnapshot !== undefined) {
        return session.gestureBaseline !== undefined && session.gestureLaneSnapshot !== undefined;
    }
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
    if (lane === undefined) {
        return false;
    }
    session.gestureBaseline = structuredClone(lane.points);
    session.gestureLaneSnapshot = {
        points: structuredClone(lane.points),
        origins: lane.points.map((_, baselineSlot): GesturePointProvenance => ({ kind: 'peer', baselineSlot })),
    };
    return true;
}

/**
 * Whether every effective smooth point among the old boundary ties can keep
 * its old predecessor when the restored boundary follows the gesture point.
 * A smooth boundary point whose old predecessor is earlier than the return
 * beat cannot: placing it after the gesture would silently change its smooth
 * segment. In that case the boundary is restored before the gesture instead,
 * preserving every old point once and declining the synthesized return.
 */
function boundaryCanServeReturn(oldLane: readonly AutomationPoint[], returnBeat: number): boolean {
    for (const [index, point] of oldLane.entries()) {
        if (point.beat !== returnBeat || point.curve !== 'smooth') {
            continue;
        }
        const next = oldLane[index + 1];
        if (next === undefined || next.beat <= returnBeat) {
            continue;
        }
        const predecessor = oldLane[index - 1];
        if (predecessor === undefined || predecessor.beat !== returnBeat) {
            return false;
        }
    }
    return true;
}

type ReleasedLaneAssembly = {
    points: AutomationPoint[];
    restoredBoundary: boolean;
};

/**
 * Assemble a release at `returnBeat`:
 *  - the merged prefix strictly before the beat,
 *  - gesture-owned points at the beat,
 *  - every reconciled old/peer boundary point once, in old-lane order,
 *  - the reconciled old tail.
 *
 * Normally the old boundary follows the gesture point and serves as the
 * return, so no duplicate return is inserted. When a smooth old boundary
 * point would lose its old predecessor there, the whole old boundary is kept
 * before the gesture instead: the old point survives exactly once, the old
 * smooth predecessor remains, and the return declines safely.
 */
function assembleReleasedLane(
    merged: GestureLane,
    oldLane: readonly AutomationPoint[],
    returnBeat: number
): ReleasedLaneAssembly {
    const oldBoundary = oldLane.filter((point) => point.beat === returnBeat);
    const tail = oldLane.filter((point) => point.beat > returnBeat);
    const prefix = merged.points.filter((point) => point.beat < returnBeat);
    const mergedAtBeat: AutomationPoint[] = [];
    for (const [index, point] of merged.points.entries()) {
        if (point.beat === returnBeat && merged.origins[index]?.kind === 'gesture') {
            mergedAtBeat.push(point);
        }
    }

    if (oldBoundary.length === 0) {
        return {
            points: [...prefix, ...merged.points.filter((point) => point.beat === returnBeat), ...tail],
            restoredBoundary: false,
        };
    }
    if (boundaryCanServeReturn(oldLane, returnBeat)) {
        return {
            points: [...prefix, ...mergedAtBeat, ...oldBoundary, ...tail],
            restoredBoundary: true,
        };
    }
    return {
        points: [...prefix, ...oldBoundary, ...mergedAtBeat, ...tail],
        restoredBoundary: true,
    };
}

function applyReleasedGesture(
    laneId: string,
    session: RecordingSession,
    thinned: AutomationPoint[],
    returnBeat: number
): AppliedReleasedGesture | undefined {
    const plan = planReleasedGesture(laneId, session);
    if (plan === undefined) {
        return undefined;
    }
    const merged = mergeGestureLane(plan.actual, thinned, returnBeat) ?? plan.actual;
    const assembled = assembleReleasedLane(merged, plan.oldLane, returnBeat);
    replaceLanePoints(laneId, assembled.points);
    return {
        oldLane: plan.oldLane,
        actual: merged,
        restoredBoundary: assembled.restoredBoundary,
    };
}

function flushHeldGesture(laneId: string, session: RecordingSession, thinned: AutomationPoint[]): void {
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
    const snapshot = session.gestureLaneSnapshot;
    const baseline = session.gestureBaseline;
    if (lane === undefined || snapshot === undefined || baseline === undefined) {
        return;
    }
    const actual = annotateGestureLane(snapshot, lane.points, baseline);
    const merged = mergeGestureLane(actual, thinned) ?? actual;
    replaceLanePoints(laneId, merged.points);
    session.gestureLaneSnapshot = merged;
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

    // The peer-reconciled pre-gesture lane was built from the live lane and
    // its actual merge claims before this release's samples merged. It already
    // restored the boundary and tail, and now anchors the return point and
    // guards only when no old boundary point served as the return.
    const reconciledLane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId) ?? lane;
    const baseline = oldLane ?? session.gestureBaseline ?? lane.points;
    const returnPoint = buildTouchReturnPoint(baseline, lastThinned.beat);
    if (returnPoint !== null && canPlaceReturnPoint(reconciledLane, baseline, returnPoint)) {
        // Zero merge epsilon: the return point is the hard step back to the old
        // curve at the last captured beat. It must follow that recorded point in
        // the tied-point order, not replace it.
        mergeRecordedPoints(laneId, [returnPoint], 0);
    }
}

function applyGestureFlush(
    laneId: string,
    session: RecordingSession,
    thinned: AutomationPoint[],
    returnToCurve: boolean
): AppliedReleasedGesture | undefined {
    const lastThinned = thinned[thinned.length - 1];
    if (returnToCurve && session.touchGesture === true && lastThinned !== undefined) {
        return applyReleasedGesture(laneId, session, thinned, lastThinned.beat);
    }
    if (session.touchGesture === true) {
        flushHeldGesture(laneId, session, thinned);
    } else {
        mergeRecordedPoints(laneId, thinned);
    }
    return undefined;
}

function finalizeGestureRelease(
    laneId: string,
    session: RecordingSession,
    thinned: readonly AutomationPoint[],
    released: AppliedReleasedGesture | undefined
): void {
    if (released?.restoredBoundary !== true) {
        addTouchReturnPoint(laneId, session, thinned, released?.oldLane);
    }
    session.gestureBaseline = undefined;
    session.gestureLaneSnapshot = undefined;
    session.touchGesture = undefined;
}

export function flushPendingPoints(key: string, returnToCurve = false): void {
    const points = pendingPoints.get(key);
    const session = activeRecording.get(key);
    if (!points || points.length === 0 || !session) {
        return;
    }

    const laneId = findRecordingLaneId(session);
    if (!laneId) {
        if (session.lanePin) {
            retireRecordingSession(key);
        }
        return;
    }

    if (!prepareTouchGestureBaseline(laneId, session)) {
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
    const released = applyGestureFlush(laneId, session, thinned, returnToCurve);
    if (returnToCurve) {
        finalizeGestureRelease(laneId, session, thinned, released);
    }
    pendingPoints.set(key, []);
    pendingOwners.set(key, []);
}
