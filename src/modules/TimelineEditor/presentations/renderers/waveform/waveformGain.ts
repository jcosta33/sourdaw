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

const playedPoints = (envelope: ClipGainEnvelope): ClipGainEnvelope['points'] =>
    envelope.points.map((point) => ({ ...point, gainDb: playedGainDb(point.gainDb) }));

const sampleDb = (points: ClipGainEnvelope['points'], beatOffset: number): number =>
    sampleGainEnvelopeSeries(points, beatOffset, beatOffset)[0]?.gainDb ?? 0;

export function envelopeDbAt(envelope: ClipGainEnvelope, beatOffset: number): number {
    return sampleDb(playedPoints(envelope), beatOffset);
}

/** The linear gain the enabled envelope adds at a beat into its clip. Its points are limited once, for many beats. */
export function createEnvelopeGain(envelope: ClipGainEnvelope | undefined): (beatOffset: number) => number {
    if (!isEnvelopeShaping(envelope)) {
        return () => 1;
    }
    const points = playedPoints(envelope);
    return (beatOffset) => envelopeGainDbToLinear(sampleDb(points, beatOffset));
}
