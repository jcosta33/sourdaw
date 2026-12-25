/**
 * The level of each frequency in one piece of Fermenter's output, in dB relative to full scale, and the part
 * of the audible range a piece can show.
 */
import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

/** The consecutive samples in one piece of output, as the instrument's processor sends it. */
export const OUTPUT_PIECE_SAMPLES = 128;

/** The bottom of the scale. A frequency at or below it is not part of the picture. */
export const SPECTRUM_FLOOR_DB = -90;

export type SpectrumAxis = Readonly<{ lowestHz: number; highestHz: number }>;

/**
 * A piece tells frequencies apart in steps of the sample rate over its length, so the axis starts at the
 * first step and stops at half the sample rate, inside the audible range.
 */
export function spectrumAxis(sampleRate: number): SpectrumAxis {
    return {
        lowestHz: Math.max(MIN_AUDIBLE_FREQ_HZ, sampleRate / OUTPUT_PIECE_SAMPLES),
        highestHz: Math.min(MAX_AUDIBLE_FREQ_HZ, sampleRate / 2),
    };
}

/** Where a frequency stands on the logarithmic axis, from 0 at its lowest to 1 at its highest. */
export function spectrumAxisShare(frequency: number, { lowestHz, highestHz }: SpectrumAxis): number {
    return Math.log(frequency / lowestHz) / Math.log(highestHz / lowestHz);
}

/** Puts each value where the butterflies below expect it: at the index with its bits reversed. */
function reorder(values: Float64Array): void {
    let target = 0;
    for (let index = 1; index < values.length; index++) {
        let bit = values.length >> 1;
        while (target & bit) {
            target ^= bit;
            bit >>= 1;
        }
        target |= bit;

        if (index < target) {
            const held = values[index]!;
            values[index] = values[target]!;
            values[target] = held;
        }
    }
}

/** Radix-2 FFT in place. The length of both arrays is the same power of two. */
function transform(real: Float64Array, imaginary: Float64Array): void {
    reorder(real);
    reorder(imaginary);

    for (let size = 2; size <= real.length; size *= 2) {
        const half = size / 2;
        for (let start = 0; start < real.length; start += size) {
            for (let offset = 0; offset < half; offset++) {
                const angle = (-2 * Math.PI * offset) / size;
                const cosine = Math.cos(angle);
                const sine = Math.sin(angle);

                const low = start + offset;
                const high = low + half;
                const turnedReal = real[high]! * cosine - imaginary[high]! * sine;
                const turnedImaginary = real[high]! * sine + imaginary[high]! * cosine;

                real[high] = real[low]! - turnedReal;
                imaginary[high] = imaginary[low]! - turnedImaginary;
                real[low] = real[low]! + turnedReal;
                imaginary[low] = imaginary[low]! + turnedImaginary;
            }
        }
    }
}

/**
 * One level per frequency step, from 0 Hz to half the sample rate, through a Hann window. A full-scale sine
 * on a step reads 0 dB there. A step with nothing in it reads minus infinity.
 */
export function spectrumLevels(samples: Float32Array): Float32Array {
    const length = samples.length;
    if (length < 2 || (length & (length - 1)) !== 0) {
        throw new RangeError(`A spectrum needs a power-of-two number of samples, not ${length}`);
    }

    const real = new Float64Array(length);
    const imaginary = new Float64Array(length);
    let windowSum = 0;
    for (const [index, sample] of samples.entries()) {
        const weight = 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / length);
        real[index] = sample * weight;
        windowSum += weight;
    }
    transform(real, imaginary);

    const nyquist = length / 2;
    return Float32Array.from({ length: nyquist + 1 }, (_, step) => {
        // Every step but the two ends holds only half of its sine; the other half is its mirror image.
        const sides = step === 0 || step === nyquist ? 1 : 2;
        const amplitude = (Math.hypot(real[step]!, imaginary[step]!) * sides) / windowSum;
        return 20 * Math.log10(amplitude);
    });
}

/** Whether any frequency above 0 Hz reaches into the scale. */
export function spectrumHasSound(levels: Float32Array): boolean {
    return levels.some((level, step) => step > 0 && level > SPECTRUM_FLOOR_DB);
}
