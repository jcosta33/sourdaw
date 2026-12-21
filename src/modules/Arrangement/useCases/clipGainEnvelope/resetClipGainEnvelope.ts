import { setEnvelope } from '../../stores/gainEnvelopeStore';

export function resetClipGainEnvelope(clipId: string, defaultPointId?: string): void {
    setEnvelope(clipId, {
        clipId,
        points: [{ id: defaultPointId ?? `gep-${crypto.randomUUID().slice(0, 6)}`, beatOffset: 0, gainDb: 0 }],
        enabled: true,
    });
}
