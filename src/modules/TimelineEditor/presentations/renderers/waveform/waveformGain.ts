import { type ClipGainEnvelope, sampleGainEnvelopeSeries } from '#/modules/Arrangement/stores';

export function isEnvelopeShaping(envelope: ClipGainEnvelope | undefined): envelope is ClipGainEnvelope {
    return envelope !== undefined && envelope.enabled && envelope.points.length > 0;
}

export function envelopeDbAt(envelope: ClipGainEnvelope, beatOffset: number): number {
    return sampleGainEnvelopeSeries(envelope.points, beatOffset, beatOffset)[0]?.gainDb ?? 0;
}

/** The linear gain the enabled envelope adds at `beatOffset` into its clip. */
export function envelopeGainAt(envelope: ClipGainEnvelope | undefined, beatOffset: number): number {
    if (!isEnvelopeShaping(envelope)) {
        return 1;
    }
    return 10 ** (envelopeDbAt(envelope, beatOffset) / 20);
}
