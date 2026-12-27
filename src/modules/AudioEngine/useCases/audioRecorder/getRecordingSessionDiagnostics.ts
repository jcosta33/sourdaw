import { activeSessions } from '../../repositories/audioRecorder/recordingSession';
import {
    describeAudioContextDiagnostic,
    type AudioContextDiagnostic,
} from '../engineAccess/describeAudioContextDiagnostic';

export type RecordingSessionDiagnostic = {
    readonly trackId: string;
    readonly status: 'starting' | 'recording' | 'stopping';
    readonly captureSampleRate: number;
    readonly producerStopFrameCount: number | null;
    readonly recordingNodeContext: AudioContextDiagnostic | null;
    readonly sourceNodeContext: AudioContextDiagnostic | null;
};

const DEFAULT_LIMIT = 16;

export function getRecordingSessionDiagnostics(limit = DEFAULT_LIMIT): readonly RecordingSessionDiagnostic[] {
    const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : DEFAULT_LIMIT;
    if (cap === 0) {
        return [];
    }
    const snapshots: RecordingSessionDiagnostic[] = [];
    for (const [trackId, recording] of activeSessions) {
        snapshots.push({
            trackId,
            status: recording.status,
            captureSampleRate: recording.captureSampleRate,
            producerStopFrameCount: recording.producerStopFrameCount,
            recordingNodeContext: describeAudioContextDiagnostic(recording.recordingNode?.context),
            sourceNodeContext: describeAudioContextDiagnostic(recording.sourceNode?.context),
        });
        if (snapshots.length >= cap) {
            break;
        }
    }
    return snapshots;
}
