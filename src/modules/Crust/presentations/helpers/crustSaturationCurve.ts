import { clamp } from '#/utils/Math/clamp';

import { type CrustPatch, type CrustSatAlgorithm } from '../../models/CrustPatch';

export type CrustSaturationSettings = Pick<CrustPatch, 'satEnabled' | 'satAlgorithm' | 'satDrive' | 'satMix'>;

export const CRUST_SATURATION_LABELS: Record<CrustSatAlgorithm, string> = {
    soft: 'Soft',
    hard: 'Hard',
    tape: 'Tape',
    tube: 'Tube',
    fold: 'Fold',
};

/** The engine holds the drive inside this range, whatever a project stores. */
const MAX_DRIVE_DB = 24;

/** Linear to two thirds of full scale, a parabolic corner to four thirds, flat beyond. */
function hardClip(value: number): number {
    const scaled = value * 0.5;
    const magnitude = Math.abs(scaled);

    if (magnitude < 1 / 3) {
        return 2 * scaled;
    }
    if (magnitude < 2 / 3) {
        const corner = 2 - 3 * magnitude;
        return (Math.sign(scaled) * (3 - corner * corner)) / 3;
    }
    return Math.sign(scaled);
}

/** The positive half saturates sooner than the negative, as a triode does. */
function tube(value: number): number {
    if (value >= 0) {
        return Math.tanh(value * 1.35) / 1.1;
    }
    return Math.tanh(value * 0.75) / 1.1;
}

/** A triangle of period four, so a level past full scale reflects back. */
function fold(value: number): number {
    const folded = ((((value + 1) % 4) + 4) % 4) - 1;

    if (folded <= 1) {
        return folded;
    }
    return 2 - folded;
}

/**
 * Each type's curve at a steady level. Tape also filters its input before the curve, which a steady
 * level passes through unchanged.
 */
const SHAPES: Record<CrustSatAlgorithm, (value: number) => number> = {
    soft: Math.tanh,
    hard: hardClip,
    tape: (value) => value / (1 + Math.abs(value)),
    tube,
    fold,
};

/** Whether the saturator changes the signal. While it does not, the engine skips it. */
export function isCrustSaturationActing({ satEnabled, satMix }: CrustSaturationSettings): boolean {
    return satEnabled && satMix > 0;
}

/** The level the saturation stage gives out for a steady level in, both as fractions of full scale. */
export function crustSaturationOutput(settings: CrustSaturationSettings, input: number): number {
    if (!isCrustSaturationActing(settings)) {
        return input;
    }

    const drive = 10 ** (clamp(settings.satDrive, 0, MAX_DRIVE_DB) / 20);
    const mix = clamp(settings.satMix / 100, 0, 1);
    const wet = SHAPES[settings.satAlgorithm](input * drive);

    return input + (wet - input) * mix;
}
