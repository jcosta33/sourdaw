import { trackStore } from '#/modules/Arrangement/stores';

import { findEnabledTrackAutomationLane } from './findEnabledTrackAutomationLane';
import { findLaneId } from './findLaneId';
import { type RecordingSession } from './recordingSessionState';

export function findRecordingLaneId(session: RecordingSession): string | null {
    const pin = session.lanePin;
    if (!pin) {
        const track = trackStore.value?.tracks.find((candidate) => candidate.id === session.trackId);
        if (session.parameterId === 'gain' && track?.automationMode === 'write') {
            return findEnabledTrackAutomationLane(session.trackId, 'gain')?.id ?? findLaneId(session.trackId, 'gain');
        }
        return findLaneId(session.trackId, session.parameterId);
    }
    if (!pin.isEligible()) {
        return null;
    }
    return findEnabledTrackAutomationLane(session.trackId, session.parameterId, pin.laneId)?.id ?? null;
}

