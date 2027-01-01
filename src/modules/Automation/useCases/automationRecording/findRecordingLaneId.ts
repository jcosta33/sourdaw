import { findEnabledTrackAutomationLane } from './findEnabledTrackAutomationLane';
import { findLaneId } from './findLaneId';
import { type RecordingSession } from './recordingSessionState';

export function findRecordingLaneId(session: RecordingSession): string | null {
    const pin = session.lanePin;
    if (!pin) {
        return findLaneId(session.trackId, session.parameterId);
    }
    if (!pin.isEligible()) {
        return null;
    }
    return findEnabledTrackAutomationLane(session.trackId, session.parameterId, pin.laneId)?.id ?? null;
}
