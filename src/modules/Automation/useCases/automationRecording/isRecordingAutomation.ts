import { trackStore } from '#/modules/Arrangement/stores';

import { isRecordingAutomationByKey } from './isRecordingAutomationByKey';
import { makeKey } from './makeKey';
import { activeRecording } from './recordingSessionState';

export function isRecordingAutomation(trackId: string, parameterId: string): boolean {
    if (activeRecording.size === 0) {
        return false;
    }
    const key = makeKey(trackId, parameterId);
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    const mode = track?.automationMode;
    if (mode !== 'touch' && mode !== 'write' && mode !== 'latch') {
        return false;
    }
    if (isRecordingAutomationByKey(key, mode)) {
        return true;
    }
    for (const [sessionKey, session] of activeRecording) {
        if (
            session.lanePin !== undefined &&
            session.trackId === trackId &&
            session.parameterId === parameterId &&
            isRecordingAutomationByKey(sessionKey, mode)
        ) {
            return true;
        }
    }
    return false;
}
