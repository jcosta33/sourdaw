import { FREQUENCY_RANGES, type FrequencyBand } from '../../models/MixComparisonTypes';

import {
    addFrameMagnitudeSpectrum,
    createFrameMagnitudeSpectrumWorkspace,
    type FrameMagnitudeSpectrumWorkspace,
} from './fftSpectrum';

/**
 * Spectral centroid, rolloff and per-band energy of a render.
 *
 * Uses an 8192-point Hann-windowed multi-frame FFT (~5.86 Hz bin spacing at
 * 48 kHz) that never mutates `Meyda` singletons.
 *
 * Every frame is measured from the elementwise sum of the per-channel amplitude
 * spectra. Channel 0 alone describes half a stereo render — a hard-panned tone
 * is simply absent from it — and a mono downmix cancels anti-phase content, so
 * either would report a spectrum the render does not have. Summing magnitudes
 * cancels nothing, because a magnitude carries no sign.
 *
 * Those frame spectra accumulate twice, and each figure reads the accumulation
 * its own definition asks for. The centroid reads the summed amplitudes, so it
 * is the balance point of the render's mean magnitude spectrum. The rolloff and
 * the band shares read the summed squares, because energy is what adds across
 * frames.
 *
 * Each frame is measured with its own mean subtracted over real samples before
 * Hann windowing and zero-padding, so a DC offset never leaks into sub-bass
 * bins. Bin 0 stays out of all three figures as well, because DC is a level
 * reported on its own.
 */

/** 8192 samples: ~5.86 Hz resolution at 48 kHz. */
export const SPECTRUM_FRAME = 8192;
/** Minimum render length for a spectral measurement (2048 samples). */
export const MIN_SPECTRUM_FRAME = 2048;
/** 75% overlap hop for 8192-sample frames. */
const SPECTRUM_HOP = 2048;
/** Share of a render's energy that lies below the rolloff frequency. */
const ROLLOFF_ENERGY_FRACTION = 0.85;
/** Bin 0 carries DC, not a frequency: every figure here starts above it. */
const FIRST_TONAL_BIN = 1;

const BANDS = Object.keys(FREQUENCY_RANGES) as FrequencyBand[];

export type RenderSpectrumReadings = {
    readonly centroidHz: number;
    readonly rolloffHz: number;
    /** Relative energy per advertised band, summing to 1. */
    readonly bandEnergy: Readonly<Record<FrequencyBand, number>>;
};

export type MeasureRenderSpectrumInput = {
    readonly channels: readonly Float32Array[];
    readonly length: number;
    readonly sampleRate: number;
};

/** The two weightings the readings need: amplitudes for the centroid, squares for energy. */
type SpectrumAccumulation = {
    readonly interiorAmplitude: Float64Array;
    readonly fallbackAmplitude: Float64Array;
    readonly energy: Float64Array;
};

/**
 * Frame start offsets for a render of `length` samples.
 *
 * For renders >= 8192 samples, uses 75%-overlap (hop 2048) frames including
 * boundary frames so energy at the start and end of a buffer is weighted on
 * par with interior samples. For shorter renders in `[2048, 8192)`, uses
 * 2048-sample frames stepped by 2048 plus a trailing frame ending at `length`,
 * zero-padded to 8192 for bin resolution.
 */
function frameLayout(length: number): { readonly offsets: readonly number[]; readonly windowLength: number } {
    if (length < SPECTRUM_FRAME) {
        const offsets: number[] = [];
        for (let offset = 0; offset + MIN_SPECTRUM_FRAME <= length; offset += MIN_SPECTRUM_FRAME) {
            offsets.push(offset);
        }
        const finalStart = length - MIN_SPECTRUM_FRAME;
        if (finalStart > (offsets[offsets.length - 1] ?? 0)) {
            offsets.push(finalStart);
        }
        return { offsets, windowLength: MIN_SPECTRUM_FRAME };
    }

    const offsets: number[] = [];
    for (let offset = -SPECTRUM_FRAME + SPECTRUM_HOP; offset < length; offset += SPECTRUM_HOP) {
        offsets.push(offset);
    }
    return { offsets, windowLength: SPECTRUM_FRAME };
}

/** The scratch one render measurement writes its per-frame spectra through. */
type FrameSpectrumSumTarget = {
    readonly workspace: FrameMagnitudeSpectrumWorkspace;
    readonly summed: Float64Array;
};

/** Sums one frame's per-channel amplitude spectra into `summed` and returns their total. */
function sumChannelSpectra(
    channels: readonly Float32Array[],
    offset: number,
    windowLength: number,
    { workspace, summed }: FrameSpectrumSumTarget
): number | null {
    summed.fill(0);
    let total = 0;
    for (const channel of channels) {
        total += addFrameMagnitudeSpectrum(
            summed,
            { channel, offset, windowLength, fftSize: SPECTRUM_FRAME },
            workspace
        );
    }
    return Number.isFinite(total) && total > 0 ? total : null;
}

function amplitudeTotal(spectrum: Float64Array): number {
    let total = 0;
    for (let bin = FIRST_TONAL_BIN; bin < spectrum.length; bin++) {
        total += spectrum[bin] ?? 0;
    }
    return total;
}

/** Adds one frame's spectrum to both accumulations, starting them when there are none. */
function accumulateFrame(
    accumulated: SpectrumAccumulation | null,
    frame: Float64Array,
    isInterior: boolean
): SpectrumAccumulation {
    const running = accumulated ?? {
        interiorAmplitude: new Float64Array(frame.length),
        fallbackAmplitude: new Float64Array(frame.length),
        energy: new Float64Array(frame.length),
    };
    const { interiorAmplitude, fallbackAmplitude, energy } = running;
    for (let bin = 0; bin < frame.length; bin++) {
        const amplitude = frame[bin] ?? 0;
        if (isInterior) {
            interiorAmplitude[bin] = (interiorAmplitude[bin] ?? 0) + amplitude;
        }
        fallbackAmplitude[bin] = (fallbackAmplitude[bin] ?? 0) + amplitude;
        energy[bin] = (energy[bin] ?? 0) + amplitude * amplitude;
    }
    return running;
}

function binHz(bin: number, sampleRate: number): number {
    return (bin * sampleRate) / SPECTRUM_FRAME;
}

/** Amplitude-weighted mean bin, in hertz, or `null` when no bin above DC carries amplitude. */
function centroidHz(spectrum: Float64Array, sampleRate: number): number | null {
    let weightedBins = 0;
    let amplitude = 0;
    for (let bin = FIRST_TONAL_BIN; bin < spectrum.length; bin++) {
        const binAmplitude = spectrum[bin] ?? 0;
        weightedBins += bin * binAmplitude;
        amplitude += binAmplitude;
    }
    if (!Number.isFinite(amplitude) || amplitude <= 0) {
        return null;
    }
    return binHz(weightedBins / amplitude, sampleRate);
}

/** Lowest frequency below which the render carries its rolloff share of energy. */
function rolloffHz(energy: Float64Array, sampleRate: number): number {
    let total = 0;
    for (let bin = FIRST_TONAL_BIN; bin < energy.length; bin++) {
        total += energy[bin] ?? 0;
    }
    const threshold = ROLLOFF_ENERGY_FRACTION * total;
    let cumulative = 0;
    for (let bin = FIRST_TONAL_BIN; bin < energy.length; bin++) {
        cumulative += energy[bin] ?? 0;
        if (cumulative >= threshold) {
            return binHz(bin, sampleRate);
        }
    }
    return binHz(energy.length - 1, sampleRate);
}

function bandOfBin(bin: number, sampleRate: number): FrequencyBand | null {
    const centerHz = binHz(bin, sampleRate);
    for (const band of BANDS) {
        const [low, high] = FREQUENCY_RANGES[band];
        if (centerHz >= low && centerHz < high) {
            return band;
        }
    }
    return null;
}

/** The accumulated bin energy as shares per band, or `null` when the bands carry none. */
function bandEnergyProfile(energy: Float64Array, sampleRate: number): Record<FrequencyBand, number> | null {
    const totals = {} as Record<FrequencyBand, number>;
    for (const band of BANDS) {
        totals[band] = 0;
    }
    for (let bin = FIRST_TONAL_BIN; bin < energy.length; bin++) {
        const band = bandOfBin(bin, sampleRate);
        if (band) {
            totals[band] += energy[bin] ?? 0;
        }
    }

    const total = BANDS.reduce((sum, band) => sum + totals[band], 0);
    if (!Number.isFinite(total) || total <= 0) {
        return null;
    }
    const profile = {} as Record<FrequencyBand, number>;
    for (const band of BANDS) {
        profile[band] = totals[band] / total;
    }
    return profile;
}

/**
 * Returns `null` when the render is shorter than `MIN_SPECTRUM_FRAME`, or when
 * every frame carries nothing but a constant.
 */
export function measureRenderSpectrum({
    channels,
    length,
    sampleRate,
}: MeasureRenderSpectrumInput): RenderSpectrumReadings | null {
    if (length < MIN_SPECTRUM_FRAME || channels.length === 0) {
        return null;
    }

    const { offsets, windowLength } = frameLayout(length);
    const workspace = createFrameMagnitudeSpectrumWorkspace(SPECTRUM_FRAME);
    const summed = new Float64Array((SPECTRUM_FRAME >> 1) + 1);
    const target = { workspace, summed };
    let accumulated: SpectrumAccumulation | null = null;

    for (const offset of offsets) {
        const total = sumChannelSpectra(channels, offset, windowLength, target);
        if (total === null) {
            continue;
        }
        const isInterior = offset >= 0 && offset + windowLength <= length;
        accumulated = accumulateFrame(accumulated, summed, isInterior);
    }

    if (!accumulated) {
        return null;
    }
    const interiorTonal = amplitudeTotal(accumulated.interiorAmplitude);
    const fallbackTonal = amplitudeTotal(accumulated.fallbackAmplitude);
    const centroidSource =
        interiorTonal >= 0.05 * fallbackTonal ? accumulated.interiorAmplitude : accumulated.fallbackAmplitude;
    const centroid = centroidHz(centroidSource, sampleRate);
    const bandEnergy = bandEnergyProfile(accumulated.energy, sampleRate);
    if (centroid === null || !bandEnergy) {
        return null;
    }

    return {
        centroidHz: centroid,
        rolloffHz: rolloffHz(accumulated.energy, sampleRate),
        bandEnergy,
    };
}
