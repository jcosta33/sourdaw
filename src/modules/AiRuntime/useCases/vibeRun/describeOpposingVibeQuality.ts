import { type OpposingVibeQuality } from './readOpposingVibeQualities';
import { readVibeMetricLabel } from './readVibeMetricLabel';

function describeMeasure(quality: OpposingVibeQuality): string {
    if (quality.metric === 'frequencyBandEnergy' && quality.band !== null) {
        return `${quality.band} band`;
    }
    return readVibeMetricLabel(quality.metric, quality.band);
}

/** The pull as a card or refusal states it, for example "warm raises and tight lowers the vocal's bass band". */
export function describeOpposingVibeQuality(quality: OpposingVibeQuality): string {
    return `${quality.raises} raises and ${quality.lowers} lowers the ${quality.role}'s ${describeMeasure(quality)}`;
}
