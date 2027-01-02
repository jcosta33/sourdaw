import { preparedSessions } from './recordingSession';
import { retirePreparedRecordingSession } from './retirePreparedRecordingSession';

export function releasePreparedAudioRecording(trackId?: string): void {
    if (trackId !== undefined) {
        const prepared = preparedSessions.get(trackId);
        if (!prepared) {
            return;
        }
        preparedSessions.delete(trackId);
        retirePreparedRecordingSession(prepared);
        return;
    }
    const entries = [...preparedSessions.values()];
    preparedSessions.clear();
    for (const prepared of entries) {
        retirePreparedRecordingSession(prepared);
    }
}
