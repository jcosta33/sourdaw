import { liveLoopRecordingTempFiles } from './loopRecordingTempFiles';
import { activeSessions, recordingTempFilesBeingRead } from './recordingSession';

/**
 * Whether a live recording session or an outstanding read in this tab owns `name`.
 */
export function isHeldRecordingName(name: string): boolean {
    if (recordingTempFilesBeingRead.has(name) || liveLoopRecordingTempFiles.has(name)) {
        return true;
    }
    for (const session of activeSessions.values()) {
        if (session.tempFile === name) {
            return true;
        }
    }
    return false;
}
