import { REFERENCE_SAMPLE_RATE } from './FermenterWaveReference';

/** How much louder or quieter a quiet sine of this frequency comes out, as a factor. */
export type FermenterFilterGain = (frequency: number) => number;

/**
 * What a filter does with a quiet signal. A ladder whose feedback reaches its critical value has no such
 * response: it sounds by itself. Its gain is then the one just below that point, whose peak stands where the
 * ladder starts to ring. The Moog ladder settles there too; the diode ladder, driven far past its critical
 * feedback, settles lower. Where one stage is already unstable there is nothing to show.
 */
export type FermenterFilterBehaviour =
    | { kind: 'response'; gain: FermenterFilterGain }
    | { kind: 'selfOscillating'; gain: FermenterFilterGain }
    | { kind: 'noCurve' };

/** A frequency as the engine's trapezoidal stages see it, at the one rate the response is worked out at. */
export function prewarped(frequency: number): number {
    return Math.tan((Math.PI * frequency) / REFERENCE_SAMPLE_RATE);
}

/** A frequency as an angle on the unit circle. */
export function radiansPerSample(frequency: number): number {
    return (2 * Math.PI * frequency) / REFERENCE_SAMPLE_RATE;
}
