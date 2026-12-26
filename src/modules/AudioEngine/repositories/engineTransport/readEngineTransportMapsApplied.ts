import { type EngineTransportMapsApplied } from '../../models/EngineTransportPosition';

export function readEngineTransportMapsApplied(response: unknown): EngineTransportMapsApplied | null {
    if (typeof response !== 'object' || response === null) {
        return null;
    }

    const payload = response as Record<string, unknown>;
    const sampleRate = payload.sampleRate;
    const tempoSegments = payload.tempoSegments;
    const timeSignatureSegments = payload.timeSignatureSegments;
    const admittedBatch = payload.admittedBatch;
    if (
        typeof sampleRate !== 'number' ||
        typeof tempoSegments !== 'number' ||
        typeof timeSignatureSegments !== 'number' ||
        typeof admittedBatch !== 'number'
    ) {
        return null;
    }

    const applied = {
        sampleRate,
        tempoSegments,
        timeSignatureSegments,
        loopEnabled: payload.loopEnabled === true,
        admittedBatch,
    };
    if (typeof payload.authoredLoopFramesMatch === 'boolean') {
        return { ...applied, authoredLoopFramesMatch: payload.authoredLoopFramesMatch };
    }
    return applied;
}
