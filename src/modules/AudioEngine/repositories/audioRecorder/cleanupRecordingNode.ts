import { checkAllRecordingsStopped } from './checkAllRecordingsStopped';
import { cleanupNodesForRecordingSession } from './cleanupNodesForRecordingSession';
import { activeSessions, type RecordingSession } from './recordingSession';
import { removeRecordingTempFile } from './removeRecordingTempFile';
import { terminateRecordingWorker } from './terminateRecordingWorker';

type CleanupRecordingNodeInput = {
    expectedSession: RecordingSession;
    trackId: string;
};

export function cleanupRecordingNode({ expectedSession, trackId }: CleanupRecordingNodeInput): void {
    const session = activeSessions.get(trackId);
    if (session !== expectedSession) {
        return;
    }

    terminateRecordingWorker(session);
    cleanupNodesForRecordingSession(session);
    removeRecordingTempFile(session);
    activeSessions.delete(trackId);
    checkAllRecordingsStopped();
}
