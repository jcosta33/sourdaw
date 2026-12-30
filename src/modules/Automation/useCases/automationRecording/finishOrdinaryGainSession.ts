import { commitRecordedPass } from './commitRecordedPass';
import { queueOrdinaryGainHistory } from './ordinaryGainRecordingHistory';
import { activeRecording, pendingPoints } from './recordingSessionState';
import { retireRecordingSession } from './retireRecordingSession';

export function finishOrdinaryGainSession(key: string): void {
    const session = activeRecording.get(key);
    if (!session || session.gainWriteIdentity !== undefined || session.lanePin !== undefined) {
        return;
    }
    if (pendingPoints.get(key)?.length || session.lastValue !== null) {
        let mode: 'touch' | 'latch' | 'write' = 'latch';
        let boundary = session.lastRawBeat ?? null;
        if (session.touchGesture === true || session.passMode === 'touch') {
            mode = 'touch';
            boundary = null;
        } else if (session.passMode === 'write') {
            mode = 'write';
        }
        commitRecordedPass(key, mode, boundary);
    }
    queueOrdinaryGainHistory(session.trackId);
    retireRecordingSession(key);
}
