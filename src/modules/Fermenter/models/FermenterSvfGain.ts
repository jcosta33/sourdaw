import { type FermenterFilterGain, prewarped } from './FermenterFilterGain';

/**
 * The three models built on one trapezoidal state variable section (`SvfFilter`, `Ms20Filter` and `SemFilter`
 * in `filter.rs`). Such a section is exactly the analog one at `s = j x`, with `x` the ratio of the pre-warped
 * frequency to the pre-warped cutoff: `1 / (s² + s / q + 1)` for low pass, `s` above that line for band pass and
 * `s²` for high pass.
 */
function sectionDenominator(x: number, q: number): number {
    return Math.hypot(1 - x * x, x / q);
}

/** `mode` as the engine selects it: low pass, high pass, band pass, notch. */
export function svfGain(mode: number, cutoff: number, resonance: number): FermenterFilterGain {
    const warpedCutoff = prewarped(cutoff);

    return (frequency) => {
        const x = prewarped(frequency) / warpedCutoff;
        const numerators = [1, x * x, x, Math.abs(1 - x * x)] as const;
        return (numerators[mode] ?? 0) / sectionDenominator(x, resonance);
    };
}

/** A high pass into a low pass, each with the root of the resonance, and one root taken off the output. */
export function ms20Gain(cutoff: number, resonance: number): FermenterFilterGain {
    const warpedCutoff = prewarped(cutoff);
    const sectionQ = Math.sqrt(resonance);

    return (frequency) => {
        const x = prewarped(frequency) / warpedCutoff;
        const denominator = sectionDenominator(x, sectionQ);
        return (x * x) / (denominator * denominator) / Math.max(1, sectionQ);
    };
}

/** One section whose low and high pass are mixed: the type moves from low pass through notch to high pass. */
export function semGain(mode: number, cutoff: number, resonance: number): FermenterFilterGain {
    const morph = mode / 3;
    const lowShare = Math.min(1, 2 - 2 * morph);
    const highShare = Math.min(1, 2 * morph);
    const warpedCutoff = prewarped(cutoff);

    return (frequency) => {
        const x = prewarped(frequency) / warpedCutoff;
        return Math.abs(lowShare - highShare * x * x) / sectionDenominator(x, resonance);
    };
}
