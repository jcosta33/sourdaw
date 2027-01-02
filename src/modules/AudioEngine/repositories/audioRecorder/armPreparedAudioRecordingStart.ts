import { readRecordingPublication } from '../../models/RecordingRingProtocol';

import { preparedSessions, type PreparedRecordingSession } from './recordingSession';

function hasPublishedOrUnstableRing(prepared: PreparedRecordingSession): boolean {
    if (prepared.status !== 'armed' || !prepared.control) {
        return false;
    }
    const publication = readRecordingPublication(prepared.control);
    return publication.status !== 'stable' || publication.sampleCount > 0;
}

function dispatchPreparedStart(
    prepared: PreparedRecordingSession,
    startFrame: number,
    startFrameChanged: boolean
): void {
    const { recordingNode, recordingWorker } = prepared;
    if (!prepared.workerReady || !recordingNode || !recordingWorker) {
        return;
    }
    if (prepared.status !== 'armed' || startFrameChanged) {
        recordingNode.port.postMessage({ type: 'start', startFrame, allowLateStart: true });
    }
    if (prepared.status !== 'armed') {
        prepared.status = 'armed';
        recordingWorker.postMessage({ type: 'start' });
    }
}

export function armPreparedAudioRecordingStart(trackId: string, startFrame: number): boolean {
    const prepared = preparedSessions.get(trackId);
    if (!prepared || prepared.status === 'cancelled' || prepared.status === 'failed') {
        return false;
    }
    if (hasPublishedOrUnstableRing(prepared)) {
        return true;
    }
    const startFrameChanged = prepared.armedStartFrame !== startFrame;
    prepared.armedStartFrame = startFrame;
    dispatchPreparedStart(prepared, startFrame, startFrameChanged);
    return true;
}
