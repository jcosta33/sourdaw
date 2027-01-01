import { commitRecordedPass } from './commitRecordedPass';
import { activeRecording } from './recordingSessionState';
import { retireRecordingSession } from './retireRecordingSession';

export function finishGainWriteSession(key: string): boolean {
    const session = activeRecording.get(key);
    if (
        session?.passMode !== 'write' ||
        session.gainWriteIdentity === undefined ||
        session.lanePin !== undefined ||
        session.touchGesture === true
    ) {
        return false;
    }

    commitRecordedPass(key, 'write', session.lastRawBeat ?? null);
    retireRecordingSession(key);
    return true;
}
