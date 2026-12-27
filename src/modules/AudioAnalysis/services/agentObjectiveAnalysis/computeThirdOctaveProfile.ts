import { type ThirdOctaveBandReading, type ThirdOctaveProfileResult } from '../../models/RelationalMixDiagnosticsTypes';

import { computeFrameMagnitudeSpectrum, createFrameMagnitudeSpectrumWorkspace } from './fftSpectrum';
import { hannEnergySum } from './hannWindowEnergy';
import { RENDER_SILENCE_LINEAR } from './measureRenderLevels';
import { buildThirdOctaveBinRanges, ISO_THIRD_OCTAVE_BANDS } from './thirdOctaveBands';

export const THIRD_OCTAVE_FFT_SIZE = 8192;
const THIRD_OCTAVE_HOP = 2048;
const FLOOR_DBFS = -120;
const FLOOR_LINEAR_POWER = 10 ** (FLOOR_DBFS / 10);
const FIRST_TONAL_BIN = 1;

export type ComputeThirdOctaveProfileInput = {
    readonly channels: readonly Float32Array[];
    readonly length: number;
    readonly sampleRate: number;
};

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
    const workspace = createFrameMagnitudeSpectrumWorkspace(THIRD_OCTAVE_FFT_SIZE);

    for (const offset of offsets) {
        for (const channel of channels) {
            const spectrum = computeFrameMagnitudeSpectrum(
                {
                    channel,
                    offset,
                    windowLength,
                    fftSize: THIRD_OCTAVE_FFT_SIZE,
                },
                workspace
            );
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
    const binRanges = buildThirdOctaveBinRanges(sampleRate, THIRD_OCTAVE_FFT_SIZE);
    const bandPowers = new Float64Array(binRanges.length);

    for (let bandIndex = 0; bandIndex < binRanges.length; bandIndex++) {
        const range = binRanges[bandIndex];
        if (!range) {
            continue;
        }
        let power = 0;
        for (let bin = range.startBin; bin <= range.endBin; bin++) {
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
