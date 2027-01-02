import { cleanupNodesForRecordingSession } from './cleanupNodesForRecordingSession';
import { type PreparedRecordingSession } from './recordingSession';
import { removeRecordingTempFile } from './removeRecordingTempFile';

export function retirePreparedRecordingSession(prepared: PreparedRecordingSession): void {
    if (prepared.status !== 'failed') {
        prepared.status = 'cancelled';
    }
    if (prepared.recordingWorker) {
        prepared.recordingWorker.onmessage = null;
        prepared.recordingWorker.onerror = null;
        prepared.recordingWorker.terminate();
        prepared.recordingWorker = null;
    }
    cleanupNodesForRecordingSession(prepared);
    removeRecordingTempFile(prepared);
    const resolveGraphReady = prepared.resolveGraphReady;
    prepared.resolveGraphReady = undefined;
    resolveGraphReady?.(null);
    const resolveReady = prepared.resolveReady;
    prepared.resolveReady = undefined;
    resolveReady?.(null);
}
