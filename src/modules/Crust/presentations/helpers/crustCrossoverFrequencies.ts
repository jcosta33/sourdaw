import { clamp } from '#/utils/Math/clamp';

import { type CrustPatch } from '../../models/CrustPatch';

const TOP_OF_SCALE_HZ = 20_000;
/** The engine holds its top split under this share of the sample rate. */
const TOP_SPLIT_LIMIT = 0.45;

export type CrustSplitSettings = Pick<CrustPatch, 'multiBand' | 'crossover1' | 'crossover2'>;

/** Every frequency the engine splits the signal at for the chosen band count, at one sample rate. */
export function crustSplitFrequencies(
    { multiBand, crossover1, crossover2 }: CrustSplitSettings,
    sampleRate: number
): number[] {
    const low = clamp(crossover1, 20, 2_000);
    const high = Math.max(clamp(crossover2, 200, 18_000), low * 2);
    const top = Math.min(high * 4, sampleRate * TOP_SPLIT_LIMIT);

    const splits: Record<CrustPatch['multiBand'], number[]> = {
        wideband: [],
        '3band': [low, high],
        '5band': [Math.max(low * 0.4, 20), low, high, top],
    };

    return splits[multiBand];
}

/** The splits below the top of the scale. A caller that names no sample rate gets the top split unlimited by one. */
export function crustCrossoverFrequencies(
    settings: CrustSplitSettings,
    sampleRate = Number.POSITIVE_INFINITY
): number[] {
    return crustSplitFrequencies(settings, sampleRate).filter((hz) => hz < TOP_OF_SCALE_HZ);
}
