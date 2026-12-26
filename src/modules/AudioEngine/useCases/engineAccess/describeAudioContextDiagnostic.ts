export type AudioContextDiagnostic = {
    readonly id: number;
    readonly state: AudioContextState;
    readonly currentTime: number;
    readonly sampleRate: number;
    readonly baseLatency: number;
    readonly outputLatency: number;
};

const contextIds = new WeakMap<AudioContext, number>();
let nextContextId = 0;

export function describeAudioContextDiagnostic(candidate: unknown): AudioContextDiagnostic | null {
    if (typeof AudioContext !== 'function' || !(candidate instanceof AudioContext)) {
        return null;
    }
    let id = contextIds.get(candidate);
    if (id === undefined) {
        nextContextId += 1;
        id = nextContextId;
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
