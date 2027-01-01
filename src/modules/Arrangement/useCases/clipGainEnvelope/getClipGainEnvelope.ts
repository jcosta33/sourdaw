import { type ClipGainEnvelope, type GainEnvelopeStoreState, getEnvelope } from '../../stores/gainEnvelopeStore';

export type { ClipGainEnvelope };

export function getClipGainEnvelope(clipId: string, envelopes?: GainEnvelopeStoreState['envelopes']): ClipGainEnvelope {
    const envelope = envelopes ? envelopes[clipId] : getEnvelope(clipId);
    if (envelope) {
        return envelope;
    }
    return {
        clipId,
        points: [{ id: `gep-default`, beatOffset: 0, gainDb: 0 }],
        enabled: true,
    };
}
