import { clamp } from '#/utils/Math/clamp';

import { type CrustPatch } from '../../models/CrustPatch';

const TOP_OF_SCALE_HZ = 20_000;

/** The frequencies the engine splits the signal at for the chosen band count, below the top of the scale. */
export function crustCrossoverFrequencies({
    multiBand,
    crossover1,
    crossover2,
}: Pick<CrustPatch, 'multiBand' | 'crossover1' | 'crossover2'>): number[] {
    const low = clamp(crossover1, 20, 2_000);
    const high = Math.max(clamp(crossover2, 200, 18_000), low * 2);

    const splits: Record<CrustPatch['multiBand'], number[]> = {
        wideband: [],
        '3band': [low, high],
        '5band': [Math.max(low * 0.4, 20), low, high, high * 4],
    };

    return splits[multiBand].filter((hz) => hz < TOP_OF_SCALE_HZ);
}
