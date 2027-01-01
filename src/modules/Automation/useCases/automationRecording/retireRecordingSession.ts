import { activeRecording, pendingOwners, pendingPoints, touchActive } from './recordingSessionState';

export function retireRecordingSession(key: string): void {
    activeRecording.get(key)?.lanePin?.dispose();
    activeRecording.delete(key);
    pendingPoints.delete(key);
    pendingOwners.delete(key);
    touchActive.delete(key);
}
