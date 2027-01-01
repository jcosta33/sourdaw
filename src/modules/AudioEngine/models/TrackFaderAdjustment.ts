import { PAN_SCALE_MAX } from '#/utils/audioLevelLaw';

export type TrackFaderControl = 'gain' | 'pan';

export function composeTrackFaderAdjustment(
    control: TrackFaderControl,
    base: number,
    overrides: ReadonlyMap<string, number> | undefined
): number {
    if (!overrides) {
        return base;
    }

    if (control === 'gain') {
        let gain = base;
        for (const multiplier of overrides.values()) {
            gain *= multiplier;
        }
        return gain;
    }

    let sum = 0;
    for (const offset of overrides.values()) {
        sum += offset;
    }
    return Math.max(-PAN_SCALE_MAX, Math.min(PAN_SCALE_MAX, base + sum * PAN_SCALE_MAX));
}
