import { type ThirdOctaveBandReading, type ThirdOctaveProfileResult } from '../../models/RelationalMixDiagnosticsTypes';

import { computeFrameMagnitudeSpectrum } from './fftSpectrum';
import { RENDER_SILENCE_LINEAR } from './measureRenderLevels';

/**
 * Standard 29 ISO 266 1/3-octave center frequencies from 25 Hz to 16 kHz.
 * Band edges follow IEC 61260 base-2 ratios: `centerHz / 2^(1/6)` to `centerHz * 2^(1/6)`.
 */
export const ISO_THIRD_OCTAVE_CENTERS_HZ = [
    25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150,
    4000, 5000, 6300, 8000, 10000, 12500, 16000,
] as const;

export const THIRD_OCTAVE_FFT_SIZE = 8192;
const THIRD_OCTAVE_HOP = 2048;
const FLOOR_DBFS = -120;
const FLOOR_LINEAR_POWER = 10 ** (FLOOR_DBFS / 10);
const HALF_THIRD_OCTAVE_RATIO = 2 ** (1 / 6);
const FIRST_TONAL_BIN = 1;

export type ThirdOctaveBandSpec = {
    readonly centerHz: number;
    readonly label: string;
    readonly lowHz: number;
    readonly highHz: number;
};

function formatBandLabel(centerHz: number): string {
    if (centerHz >= 1000) {
        const khz = centerHz / 1000;
        const formatted = Number.isInteger(khz) && khz >= 10 ? String(khz) : khz.toFixed(1).replace(/\.0$/, '.0');
        return `${formatted} kHz`;
    }
    return `${centerHz} Hz`;
}

export const ISO_THIRD_OCTAVE_BANDS: readonly ThirdOctaveBandSpec[] = ISO_THIRD_OCTAVE_CENTERS_HZ.map((centerHz) => ({
    centerHz,
    label: formatBandLabel(centerHz),
    lowHz: centerHz / HALF_THIRD_OCTAVE_RATIO,
    highHz: centerHz * HALF_THIRD_OCTAVE_RATIO,
}));

export type ComputeThirdOctaveProfileInput = {
    readonly channels: readonly Float32Array[];
    readonly length: number;
    readonly sampleRate: number;
};

function hannEnergySum(windowLength: number): number {
    if (windowLength <= 1) {
        return windowLength === 1 ? 1 : 0;
    }
    const denom = windowLength - 1;
    let sum = 0;
    for (let i = 0; i < windowLength; i++) {
        const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
        sum += w * w;
    }
    return sum;
}

function powerToDbfs(power: number): number {
    if (!Number.isFinite(power) || power <= FLOOR_LINEAR_POWER) {
        return FLOOR_DBFS;
    }
    const db = 10 * Math.log10(power);
    return Number.isFinite(db) ? Math.max(FLOOR_DBFS, db) : FLOOR_DBFS;
}

function emptySilentProfile(sampleRate: number): ThirdOctaveProfileResult {
    return {
        silent: true,
        sampleRate,
        fftSize: THIRD_OCTAVE_FFT_SIZE,
        bands: ISO_THIRD_OCTAVE_BANDS.map((band) => ({
            centerHz: band.centerHz,
            label: band.label,
            lowHz: band.lowHz,
            highHz: band.highHz,
            levelDbfs: FLOOR_DBFS,
            relativeEnergy: 0,
        })),
        spectralTiltDbPerOctave: 0,
        spectralFlatness: 0,
        peakBandHz: null,
    };
}

function hasAudibleSignal(channels: readonly Float32Array[], length: number): boolean {
    if (length <= 0 || channels.length === 0) {
        return false;
    }
    for (const channel of channels) {
        for (let i = 0; i < length; i++) {
            const sample = channel[i] ?? 0;
            if (Number.isFinite(sample) && Math.abs(sample) > RENDER_SILENCE_LINEAR) {
                return true;
            }
        }
    }
    return false;
}

function computeSpectralTilt(bands: readonly ThirdOctaveBandReading[], nyquistHz: number): number {
    const peakDbfs = bands.reduce((max, band) => Math.max(max, band.levelDbfs), FLOOR_DBFS);
    const tiltFloorDbfs = Math.max(FLOOR_DBFS + 1, peakDbfs - 40);
    const audible = bands.filter((band) => band.centerHz < nyquistHz && band.levelDbfs >= tiltFloorDbfs);
    if (audible.length < 2) {
        return 0;
    }

    let sumX = 0;
    let sumY = 0;
    for (const band of audible) {
        sumX += Math.log2(band.centerHz);
        sumY += band.levelDbfs;
    }
    const meanX = sumX / audible.length;
    const meanY = sumY / audible.length;

    let numerator = 0;
    let denominator = 0;
    for (const band of audible) {
        const dx = Math.log2(band.centerHz) - meanX;
        const dy = band.levelDbfs - meanY;
        numerator += dx * dy;
        denominator += dx * dx;
    }

    if (!Number.isFinite(denominator) || denominator <= 0) {
        return 0;
    }
    const slope = numerator / denominator;
    return Number.isFinite(slope) ? slope : 0;
}

function computeSpectralFlatness(bandPowers: Float64Array): number {
    const count = bandPowers.length;
    if (count === 0) {
        return 0;
    }

    let arithmeticSum = 0;
    for (let i = 0; i < count; i++) {
        arithmeticSum += bandPowers[i] ?? 0;
    }
    const arithmeticMean = arithmeticSum / count;
    if (!Number.isFinite(arithmeticMean) || arithmeticMean <= 0) {
        return 0;
    }

    let logSum = 0;
    for (let i = 0; i < count; i++) {
        const value = Math.max(bandPowers[i] ?? 0, FLOOR_LINEAR_POWER);
        logSum += Math.log(value);
    }
    const geometricMean = Math.exp(logSum / count);
    const flatness = geometricMean / arithmeticMean;
    if (!Number.isFinite(flatness)) {
        return 0;
    }
    return Math.min(1, Math.max(0, flatness));
}

function buildFrameOffsets(length: number): { readonly offsets: readonly number[]; readonly windowLength: number } {
    if (length < THIRD_OCTAVE_FFT_SIZE) {
        return { offsets: [0], windowLength: length };
    }
    const offsets: number[] = [];
    for (let offset = 0; offset + THIRD_OCTAVE_FFT_SIZE <= length; offset += THIRD_OCTAVE_HOP) {
        offsets.push(offset);
    }
    const finalStart = length - THIRD_OCTAVE_FFT_SIZE;
    if (finalStart > (offsets[offsets.length - 1] ?? 0)) {
        offsets.push(finalStart);
    }
    return { offsets, windowLength: THIRD_OCTAVE_FFT_SIZE };
}

function accumulateMeanPowerSpectrum(
    channels: readonly Float32Array[],
    offsets: readonly number[],
    windowLength: number,
    windowEnergy: number
): Float64Array {
    const binCount = (THIRD_OCTAVE_FFT_SIZE >> 1) + 1;
    const nyquistBin = binCount - 1;
    const accumulatedPower = new Float64Array(binCount);
    const frameScale = 1 / (THIRD_OCTAVE_FFT_SIZE * windowEnergy * channels.length);

    for (const offset of offsets) {
        for (const channel of channels) {
            const spectrum = computeFrameMagnitudeSpectrum({
                channel,
                offset,
                windowLength,
                fftSize: THIRD_OCTAVE_FFT_SIZE,
            });
            for (let bin = FIRST_TONAL_BIN; bin < binCount; bin++) {
                const mag = spectrum[bin] ?? 0;
                const oneSidedWeight = bin === nyquistBin ? 1 : 2;
                accumulatedPower[bin] = (accumulatedPower[bin] ?? 0) + mag * mag * oneSidedWeight * frameScale;
            }
        }
    }

    const frameCount = offsets.length;
    for (let bin = FIRST_TONAL_BIN; bin < binCount; bin++) {
        accumulatedPower[bin] = (accumulatedPower[bin] ?? 0) / frameCount;
    }

    return accumulatedPower;
}

function integrateBandPowers(accumulatedPower: Float64Array, sampleRate: number): Float64Array {
    const nyquistBin = accumulatedPower.length - 1;
    const bandPowers = new Float64Array(ISO_THIRD_OCTAVE_BANDS.length);
    const binWidthHz = sampleRate / THIRD_OCTAVE_FFT_SIZE;

    for (let bandIndex = 0; bandIndex < ISO_THIRD_OCTAVE_BANDS.length; bandIndex++) {
        const band = ISO_THIRD_OCTAVE_BANDS[bandIndex];
        if (!band) {
            continue;
        }
        const startBin = Math.max(FIRST_TONAL_BIN, Math.ceil(band.lowHz / binWidthHz));
        const endBin = Math.min(nyquistBin, Math.floor(band.highHz / binWidthHz));

        let power = 0;
        for (let bin = startBin; bin <= endBin; bin++) {
            power += accumulatedPower[bin] ?? 0;
        }
        bandPowers[bandIndex] = power;
    }

    return bandPowers;
}

function buildBandReadings(
    bandPowers: Float64Array,
    totalBandPower: number
): { readonly bands: ThirdOctaveBandReading[]; readonly peakBandHz: number | null } {
    let peakBandIndex = -1;
    let peakBandPower = -1;
    const bands: ThirdOctaveBandReading[] = ISO_THIRD_OCTAVE_BANDS.map((band, index) => {
        const power = bandPowers[index] ?? 0;
        if (power > peakBandPower) {
            peakBandPower = power;
            peakBandIndex = index;
        }
        return {
            centerHz: band.centerHz,
            label: band.label,
            lowHz: band.lowHz,
            highHz: band.highHz,
            levelDbfs: powerToDbfs(power),
            relativeEnergy: power / totalBandPower,
        };
    });

    const peakBandHz = peakBandIndex >= 0 ? (ISO_THIRD_OCTAVE_BANDS[peakBandIndex]?.centerHz ?? null) : null;
    return { bands, peakBandHz };
}

export function computeThirdOctaveProfile({
    channels,
    length,
    sampleRate,
}: ComputeThirdOctaveProfileInput): ThirdOctaveProfileResult {
    const safeSampleRate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48000;
    if (!hasAudibleSignal(channels, length)) {
        return emptySilentProfile(safeSampleRate);
    }

    const { offsets, windowLength } = buildFrameOffsets(length);
    const windowEnergy = hannEnergySum(windowLength);
    if (windowEnergy <= 0 || offsets.length === 0) {
        return emptySilentProfile(safeSampleRate);
    }

    const accumulatedPower = accumulateMeanPowerSpectrum(channels, offsets, windowLength, windowEnergy);
    const bandPowers = integrateBandPowers(accumulatedPower, safeSampleRate);

    let totalBandPower = 0;
    for (let i = 0; i < bandPowers.length; i++) {
        totalBandPower += bandPowers[i] ?? 0;
    }

    if (!Number.isFinite(totalBandPower) || totalBandPower <= FLOOR_LINEAR_POWER) {
        return emptySilentProfile(safeSampleRate);
    }

    const { bands, peakBandHz } = buildBandReadings(bandPowers, totalBandPower);

    return {
        silent: false,
        sampleRate: safeSampleRate,
        fftSize: THIRD_OCTAVE_FFT_SIZE,
        bands,
        spectralTiltDbPerOctave: computeSpectralTilt(bands, safeSampleRate / 2),
        spectralFlatness: computeSpectralFlatness(bandPowers),
        peakBandHz,
    };
}
