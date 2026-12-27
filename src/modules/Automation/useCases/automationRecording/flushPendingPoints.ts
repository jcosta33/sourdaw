import { trackStore } from '#/modules/Arrangement/stores';

import { automationStore } from '../../stores/automationStore';
import { batchAddAutomationPoints } from '../automation/batchAddAutomationPoints';
import { simplifyGesturePoints } from '../automation/simplifyGesturePoints';

import { buildTouchReturnPoint } from './buildTouchReturnPoint';
import { captureLaneBaseline } from './captureLaneBaseline';
import { findLaneId } from './findLaneId';
import { activeRecording, pendingOwners, pendingPoints } from './recordingSessionState';

function isTouchRecording(trackId: string): boolean {
    return trackStore.value?.tracks.find((track) => track.id === trackId)?.automationMode === 'touch';
}

export function flushPendingPoints(key: string): void {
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
    const touchTrack = isTouchRecording(session.trackId);
    const lane = touchTrack ? automationStore.value?.lanes.find((candidate) => candidate.id === laneId) : undefined;
    const lastThinned = thinned[thinned.length - 1];
    const returnPoint = lane && lastThinned ? buildTouchReturnPoint(lane.points, lastThinned.beat) : null;
    batchAddAutomationPoints(laneId, thinned);
    if (returnPoint) {
        // Zero merge epsilon: the return point is the hard step back to the old
        // curve at the last captured beat. It must follow that recorded point
        // in the tied-point order, not replace it.
        batchAddAutomationPoints(laneId, [returnPoint], 0);
    }
    pendingPoints.set(key, []);
    pendingOwners.set(key, []);
}
