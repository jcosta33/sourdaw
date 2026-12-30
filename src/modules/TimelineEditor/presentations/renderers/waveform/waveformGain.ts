import { type ClipGainEnvelope, sampleGainEnvelopeSeries } from '#/modules/Arrangement/stores';
import { envelopeGainDbToLinear } from '#/utils/clipGainEnvelopeSchedule';

const LOWEST_PLAYED_DB = 20 * Math.log10(envelopeGainDbToLinear(-Infinity));
const HIGHEST_PLAYED_DB = 20 * Math.log10(envelopeGainDbToLinear(Infinity));

/** Playback limits each point before ramping between them, so a drawn point is limited the same way. */
export function playedGainDb(gainDb: number): number {
    return Math.min(HIGHEST_PLAYED_DB, Math.max(LOWEST_PLAYED_DB, gainDb));
}

export function isEnvelopeShaping(envelope: ClipGainEnvelope | undefined): envelope is ClipGainEnvelope {
    return envelope !== undefined && envelope.enabled && envelope.points.length > 0;
}

export function envelopeDbAt(envelope: ClipGainEnvelope, beatOffset: number): number {
    const played = envelope.points.map((point) => ({ ...point, gainDb: playedGainDb(point.gainDb) }));
    return sampleGainEnvelopeSeries(played, beatOffset, beatOffset)[0]?.gainDb ?? 0;
}

/** The linear gain the enabled envelope adds at `beatOffset` into its clip. */
export function envelopeGainAt(envelope: ClipGainEnvelope | undefined, beatOffset: number): number {
    if (!isEnvelopeShaping(envelope)) {
        return 1;
    }
    return envelopeGainDbToLinear(envelopeDbAt(envelope, beatOffset));
}
