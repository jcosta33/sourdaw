import { trackStore } from '#/modules/Arrangement/stores';

import { isRecordingAutomationByKey } from './isRecordingAutomationByKey';
import { makeKey } from './makeKey';
import { activeRecording } from './recordingSessionState';

export function isRecordingAutomation(trackId: string, parameterId: string): boolean {
    const key = makeKey(trackId, parameterId);
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    if (isRecordingAutomationByKey(key, track?.automationMode)) {
        return true;
    }
    return Array.from(activeRecording).some(
        ([sessionKey, session]) =>
            session.lanePin !== undefined &&
            session.trackId === trackId &&
            session.parameterId === parameterId &&
            isRecordingAutomationByKey(sessionKey, track?.automationMode)
    );
}
