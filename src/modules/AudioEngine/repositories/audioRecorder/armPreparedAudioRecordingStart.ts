import { readRecordingPublication } from '../../models/RecordingRingProtocol';

import { preparedSessions } from './recordingSession';

export function armPreparedAudioRecordingStart(trackId: string, startFrame: number): boolean {
    const prepared = preparedSessions.get(trackId);
    if (!prepared || prepared.status === 'cancelled' || prepared.status === 'failed') {
        return false;
    }
    if (prepared.status === 'armed' && prepared.control) {
        const publication = readRecordingPublication(prepared.control);
        if (publication.status === 'stable' && publication.sampleCount > 0) {
            return true;
        }
    }
    const startFrameChanged = prepared.armedStartFrame !== startFrame;
    prepared.armedStartFrame = startFrame;
    if (prepared.workerReady && prepared.recordingNode && prepared.recordingWorker) {
        if (prepared.status !== 'armed' || startFrameChanged) {
            prepared.recordingNode.port.postMessage({ type: 'start', startFrame, allowLateStart: true });
        }
        if (prepared.status !== 'armed') {
            prepared.status = 'armed';
            prepared.recordingWorker.postMessage({ type: 'start' });
        }
    }
    return true;
}
