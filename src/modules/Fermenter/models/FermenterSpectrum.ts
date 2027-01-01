/**
 * The level of each frequency in Fermenter's output, in dB relative to full scale, and the frequencies the
 * picture of it covers.
 */
import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

/** The samples behind one reading: steps about 6 Hz apart at 48 kHz, so that low notes stand apart. */
export const SPECTRUM_FFT_SIZE = 8192;

/** The bottom of the scale. A frequency at or below it is not part of the picture. */
export const SPECTRUM_FLOOR_DB = -90;

/** Added to an AnalyserNode's reading: its Blackman window (a0 = 0.42) puts a full-scale sine at 0.42 / 2. */
export const ANALYSER_LEVEL_CORRECTION_DB = 20 * Math.log10(2 / 0.42);

export type SpectrumAxis = Readonly<{ lowestHz: number; highestHz: number }>;

/** The audible range, as far as the readings reach: from their first step to half the sample rate. */
export function spectrumAxis(sampleRate: number): SpectrumAxis {
    return {
        lowestHz: Math.max(MIN_AUDIBLE_FREQ_HZ, sampleRate / SPECTRUM_FFT_SIZE),
        highestHz: Math.min(MAX_AUDIBLE_FREQ_HZ, sampleRate / 2),
    };
}

/** Where a frequency stands on the logarithmic axis, from 0 at its lowest to 1 at its highest. */
export function spectrumAxisShare(frequency: number, { lowestHz, highestHz }: SpectrumAxis): number {
    return Math.log(frequency / lowestHz) / Math.log(highestHz / lowestHz);
}

/** Turns an analyser's readings, in place, into dB relative to full scale. */
export function correctAnalyserLevels(levels: Float32Array): void {
    let step = 0;
    for (const level of levels) {
        levels[step] = level + ANALYSER_LEVEL_CORRECTION_DB;
        step++;
    }
}

/**
 * Whether any frequency on the axis reaches into the scale. `levels` holds one level per step from 0 Hz up to,
 * not including, half the sample rate.
 */
export function spectrumHasSound(levels: Float32Array, sampleRate: number): boolean {
    const stepHz = sampleRate / (levels.length * 2);
    const { lowestHz, highestHz } = spectrumAxis(sampleRate);
    return levels.some((level, step) => {
        const frequency = step * stepHz;
        return level > SPECTRUM_FLOOR_DB && frequency >= lowestHz && frequency <= highestHz;
    });
}
