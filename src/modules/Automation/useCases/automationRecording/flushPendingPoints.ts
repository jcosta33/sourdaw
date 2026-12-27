import { trackStore } from '#/modules/Arrangement/stores';
import { boundAutomationLaneValue } from '#/utils/automationLaneBound';

import { type AutomationLane, type AutomationPoint } from '../../models/Automation';
import { automationStore } from '../../stores/automationStore';
import { batchAddAutomationPoints } from '../automation/batchAddAutomationPoints';
import { getAutomationLaneCeiling } from '../automation/getAutomationLaneCeiling';
import { simplifyGesturePoints } from '../automation/simplifyGesturePoints';

import { buildTouchReturnPoint } from './buildTouchReturnPoint';
import { captureLaneBaseline } from './captureLaneBaseline';
import { findLaneId } from './findLaneId';
import { type RecordingSession, activeRecording, pendingOwners, pendingPoints } from './recordingSessionState';

function isTouchRecording(trackId: string): boolean {
    return trackStore.value?.tracks.find((track) => track.id === trackId)?.automationMode === 'touch';
}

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

function addTouchReturnPoint(laneId: string, session: RecordingSession, thinned: readonly AutomationPoint[]): void {
    if (!isTouchRecording(session.trackId)) {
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

    const baseline = session.gestureBaseline ?? lane.points;
    if (session.touchSpannedLoop) {
        // The earlier lap's samples lie beyond the release beat on the timeline.
        // They belong to the gesture that is ending, so restore the lane they
        // covered to the pre-gesture curve before deciding on the return.
        restoreBaselineTail(laneId, baseline, lastThinned.beat);
        session.touchSpannedLoop = false;
    }
    const reconciledLane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId) ?? lane;
    const returnPoint = buildTouchReturnPoint(baseline, lastThinned.beat);
    if (returnPoint !== null && !wouldRaiseSegmentCeiling(reconciledLane, lastThinned.beat, returnPoint.value)) {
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
    }
    pendingPoints.set(key, []);
    pendingOwners.set(key, []);
}
