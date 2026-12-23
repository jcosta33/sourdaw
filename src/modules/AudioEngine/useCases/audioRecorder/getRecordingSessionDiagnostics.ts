import { activeSessions } from '../../repositories/audioRecorder/recordingSession';

export type AudioContextDiagnostic = {
    readonly id: number;
    readonly state: AudioContextState;
    readonly currentTime: number;
    readonly sampleRate: number;
    readonly baseLatency: number;
    readonly outputLatency: number;
};

export type RecordingSessionDiagnostic = {
    readonly trackId: string;
    readonly status: 'starting' | 'recording' | 'stopping';
    readonly captureSampleRate: number;
    readonly producerStopFrameCount: number | null;
    readonly recordingNodeContext: AudioContextDiagnostic | null;
    readonly sourceNodeContext: AudioContextDiagnostic | null;
};

function isAudioContextLike(candidate: unknown): candidate is AudioContext {
    if (typeof AudioContext === 'function') {
        return candidate instanceof AudioContext;
    }
    return (
        typeof candidate === 'object' &&
        candidate !== null &&
        'state' in candidate &&
        'currentTime' in candidate &&
        'sampleRate' in candidate &&
        'baseLatency' in candidate &&
        'outputLatency' in candidate
    );
}

function describeContext(candidate: unknown, contextIds: Map<AudioContext, number>): AudioContextDiagnostic | null {
    if (!isAudioContextLike(candidate)) {
        return null;
    }
    let id = contextIds.get(candidate);
    if (id === undefined) {
        id = contextIds.size + 1;
        contextIds.set(candidate, id);
    }
    return {
        id,
        state: candidate.state,
        currentTime: candidate.currentTime,
        sampleRate: candidate.sampleRate,
        baseLatency: candidate.baseLatency,
        outputLatency: candidate.outputLatency,
    };
}

const DEFAULT_LIMIT = 16;

export function getRecordingSessionDiagnostics(limit = DEFAULT_LIMIT): readonly RecordingSessionDiagnostic[] {
    const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : DEFAULT_LIMIT;
    if (cap === 0) {
        return [];
    }
    const contextIds = new Map<AudioContext, number>();
    const snapshots: RecordingSessionDiagnostic[] = [];
    for (const [trackId, recording] of activeSessions) {
        snapshots.push({
            trackId,
            status: recording.status,
            captureSampleRate: recording.captureSampleRate,
            producerStopFrameCount: recording.producerStopFrameCount,
            recordingNodeContext: describeContext(recording.recordingNode?.context, contextIds),
            sourceNodeContext: describeContext(recording.sourceNode?.context, contextIds),
        });
        if (snapshots.length >= cap) {
            break;
        }
    }
    return snapshots;
}
