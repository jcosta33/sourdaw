import { automationStore } from '../../stores/automationStore';

import { findRecordingLaneId } from './findRecordingLaneId';
import { isRecordingAutomation } from './isRecordingAutomation';
import { activeRecording } from './recordingSessionState';

/** Whether the pass holds a value that it will commit to an enabled lane. */
export function isRecordingIntoPlayingLane(trackId: string, parameterId: string): boolean {
    if (!isRecordingAutomation(trackId, parameterId)) {
        return false;
    }
    return [...activeRecording.values()].some((session) => {
        if (session.trackId !== trackId || session.parameterId !== parameterId || session.lastValue === null) {
            return false;
        }
        const laneId = findRecordingLaneId(session);
        return automationStore.value?.lanes.some((lane) => lane.id === laneId && lane.enabled !== false) ?? false;
    });
}
