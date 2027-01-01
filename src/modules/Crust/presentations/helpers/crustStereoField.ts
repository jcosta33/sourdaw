import { type CrustStereoMode } from '../../models/CrustPatch';

import { crustBandSum, crustMagnitude } from './crustBandResponses';
import { type CrustChannelPair, crustHitFrame, type CrustHitRun } from './crustHitRun';

/** At the hit, then the times the field is drawn opening again. */
const FIELD_TIMES_MS = [0, 25, 50, 100, 200] as const;

/** A place in the stereo field: mid is straight ahead, and side grows to the right. */
export type CrustFieldPoint = { mid: number; side: number };

export type CrustFieldReading = {
    ms: number;
    /** Linear gain of mid and side, or of left and right in stereo, at the hit's frequency. */
    gains: CrustChannelPair;
};

/** What the two channels lose at the hit's frequency, final stage included, at the hit and as they come back. */
export function crustFieldGains(run: CrustHitRun): CrustFieldReading[] {
    return FIELD_TIMES_MS.map((ms): CrustFieldReading => {
        const frame = crustHitFrame(run, ms);
        const gain = (side: 0 | 1): number => {
            const bandGains = frame.bandGains.map((gains) => gains[side]);
            return crustMagnitude(crustBandSum(run.hitResponses, bandGains)) * frame.finalGain;
        };

        return { ms, gains: [gain(0), gain(1)] };
    });
}

/** Where a sound from one direction ends up once the two channels take their gains. */
export function crustFieldDirection(
    stereoMode: CrustStereoMode,
    gains: CrustChannelPair,
    from: CrustFieldPoint
): CrustFieldPoint {
    if (stereoMode === 'ms') {
        return { mid: from.mid * gains[0], side: from.side * gains[1] };
    }
    const left = ((from.mid - from.side) * gains[0]) / 2;
    const right = ((from.mid + from.side) * gains[1]) / 2;

    return { mid: left + right, side: right - left };
}
