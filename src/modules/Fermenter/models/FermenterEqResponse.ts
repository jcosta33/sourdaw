/**
 * The Fermenter's three band EQ: which values make up each band, and what the bands do to a signal. All three
 * are bells, and the arithmetic is the engine's (`ParametricEq` in `crates/daw-dsp/src/fermenter/effects.rs`).
 */
import { fermenterEqBandAtWork, type FermenterEffectValues } from './FermenterEffectChain';
import { REFERENCE_SAMPLE_RATE } from './FermenterWaveReference';

export const FERMENTER_EQ_BANDS = [
    { name: 'Low', frequencyKey: 'eqLowFreq', gainKey: 'eqLowGain', qKey: 'eqLowQ' },
    { name: 'Mid', frequencyKey: 'eqMidFreq', gainKey: 'eqMidGain', qKey: 'eqMidQ' },
    { name: 'High', frequencyKey: 'eqHighFreq', gainKey: 'eqHighGain', qKey: 'eqHighQ' },
] as const;

export type FermenterEqBand = (typeof FERMENTER_EQ_BANDS)[number];

type Bell = { frequency: number; gain: number; q: number };

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

/** The level of one bell at a frequency, in dB, from its biquad coefficients at the reference sample rate. */
function bellLevelDb(at: number, { frequency, gain, q }: Bell): number {
    const amplitude = 10 ** (clamp(gain, -24, 24) / 40);
    const centre = (2 * Math.PI * clamp(frequency, 20, 20_000)) / REFERENCE_SAMPLE_RATE;
    const alpha = Math.sin(centre) / (2 * clamp(q, 0.1, 20));
    const middle = -2 * Math.cos(centre);
    const numerator = [1 + alpha * amplitude, middle, 1 - alpha * amplitude] as const;
    const denominator = [1 + alpha / amplitude, middle, 1 - alpha / amplitude] as const;

    const angle = (2 * Math.PI * at) / REFERENCE_SAMPLE_RATE;
    function power([now, once, twice]: readonly [number, number, number]): number {
        const real = now + once * Math.cos(angle) + twice * Math.cos(2 * angle);
        const imaginary = once * Math.sin(angle) + twice * Math.sin(2 * angle);
        return real * real + imaginary * imaginary;
    }

    return 10 * Math.log10(power(numerator) / power(denominator));
}

/** The level of the three bands in a row at a frequency. A band the engine skips adds nothing. */
export function eqLevelDb(frequency: number, values: FermenterEffectValues): number {
    return FERMENTER_EQ_BANDS.reduce((level, band) => {
        const gain = values[band.gainKey];
        if (!fermenterEqBandAtWork(gain)) {
            return level;
        }
        return level + bellLevelDb(frequency, { frequency: values[band.frequencyKey], gain, q: values[band.qKey] });
    }, 0);
}
