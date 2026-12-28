import { isRecordingSampleCount } from '../../models/RecordingRingProtocol';
import { audioRecordingStore } from '../../stores/audioRecordingStore';

import { armRecordingStopFlushTimer } from './armRecordingStopFlushTimer';
import { activeSessions, recordingLifecycleState } from './recordingSession';
import { settleRecordingSession } from './settleRecordingSession';
import { waitForRecordingSessions } from './waitForRecordingSessions';

function stopMessage(requestedFrame: number | undefined): { type: string; prefixEndFrame?: number } {
    if (requestedFrame === undefined) {
        return { type: 'stop' };
    }
    return { type: 'stop', prefixEndFrame: requestedFrame };
}

export function stopAudioRecording(gesture?: { context: AudioContext; contextSeconds: number }): Promise<void> {
    recordingLifecycleState.startGeneration++;
    const sessions = [...activeSessions.values()];
    const stoppedTrackIds = new Set(sessions.map(({ trackId }) => trackId));
    for (const session of sessions) {
        if (session.status === 'stopping' || activeSessions.get(session.trackId) !== session) {
            continue;
        }
        session.status = 'stopping';
        const manualStop = session.manualStop;
        if (gesture && manualStop?.hasBrowserClock()) {
            const frame = Math.round(gesture.contextSeconds * session.captureSampleRate);
            if (gesture.context !== manualStop.context || !isRecordingSampleCount(frame)) {
                // Match asynchronous port settlement, after Transport has closed the take.
                queueMicrotask(() =>
                    settleRecordingSession(session, { kind: 'failed', reason: 'invalid-capture-metadata' })
                );
                continue;
            }
            manualStop.requestedFrame = frame;
        }
        armRecordingStopFlushTimer(session);
        const message = stopMessage(manualStop?.requestedFrame);
        session.recordingNode?.port.postMessage(message);
    }

    audioRecordingStore.set({ ...audioRecordingStore.value!, isRecording: false });
    return waitForRecordingSessions(stoppedTrackIds);
}
