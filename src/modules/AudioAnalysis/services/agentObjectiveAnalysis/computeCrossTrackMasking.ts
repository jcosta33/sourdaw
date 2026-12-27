import {
    type AnalyzeCrossTrackMaskingInput,
    type CrossTrackMaskingConflict,
    type CrossTrackMaskingResult,
} from '../../models/RelationalMixDiagnosticsTypes';

import { ISO_THIRD_OCTAVE_BANDS } from './computeThirdOctaveProfile';
import { computeFrameMagnitudeSpectrum } from './fftSpectrum';
import { readRenderChannels } from './readRenderChannels';

const DEFAULT_WINDOW_SIZE = 4096;
const MIN_WINDOW_SIZE = 512;
const MAX_WINDOW_SIZE = 16384;
const DEFAULT_MAX_CONFLICTS = 20;
const AUDIBLE_FLOOR_DBFS = -60;
const AUDIBLE_FLOOR_POWER = 10 ** (AUDIBLE_FLOOR_DBFS / 10);
const FULL_LOUDNESS_DBFS = -18;
const MIN_REPORTABLE_OVERLAP_SCORE = 0.05;
const FIRST_TONAL_BIN = 1;

function resolveWindowSize(requested: number | undefined): number {
    if (
        requested !== undefined &&
        Number.isInteger(requested) &&
        requested >= MIN_WINDOW_SIZE &&
        requested <= MAX_WINDOW_SIZE &&
        (requested & (requested - 1)) === 0
    ) {
        return requested;
    }
    return DEFAULT_WINDOW_SIZE;
}

function resolveHopSize(requested: number | undefined, windowSize: number): number {
    if (requested !== undefined && Number.isInteger(requested) && requested >= 1 && requested <= windowSize) {
        return requested;
    }
    return windowSize >> 1;
}

function resolveMaxConflicts(requested: number | undefined): number {
    if (requested !== undefined && Number.isInteger(requested) && requested >= 0) {
        return requested;
    }
    return DEFAULT_MAX_CONFLICTS;
}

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

function buildBandBinRanges(
    sampleRate: number,
    fftSize: number
): readonly { readonly startBin: number; readonly endBin: number }[] {
    const nyquistBin = fftSize >> 1;
    const binWidthHz = sampleRate / fftSize;
    return ISO_THIRD_OCTAVE_BANDS.map((band) => ({
        startBin: Math.max(FIRST_TONAL_BIN, Math.ceil(band.lowHz / binWidthHz)),
        endBin: Math.min(nyquistBin, Math.floor(band.highHz / binWidthHz)),
    }));
}

type BandBinRange = {
    readonly startBin: number;
    readonly endBin: number;
};

type TrackEnvelopeInput = {
    readonly channels: readonly Float32Array[];
    readonly trackLength: number;
    readonly frameOffsets: readonly number[];
    readonly windowSize: number;
    readonly bandBinRanges: readonly BandBinRange[];
};

type AccumulateFrameBandsInput = {
    readonly spectrum: Float64Array;
    readonly envelopes: Float64Array[];
    readonly bandBinRanges: readonly BandBinRange[];
    readonly frameIndex: number;
    readonly frameScale: number;
    readonly nyquistBin: number;
};

function accumulateFrameBands({
    spectrum,
    envelopes,
    bandBinRanges,
    frameIndex,
    frameScale,
    nyquistBin,
}: AccumulateFrameBandsInput): void {
    for (let bandIndex = 0; bandIndex < bandBinRanges.length; bandIndex++) {
        const range = bandBinRanges[bandIndex];
        const env = envelopes[bandIndex];
        if (!range || !env) {
            continue;
        }
        let bandPower = 0;
        for (let bin = range.startBin; bin <= range.endBin; bin++) {
            const mag = spectrum[bin] ?? 0;
            const oneSidedWeight = bin === nyquistBin ? 1 : 2;
            bandPower += mag * mag * oneSidedWeight * frameScale;
        }
        env[frameIndex] = (env[frameIndex] ?? 0) + bandPower;
    }
}

function computeTrackBandEnvelopes({
    channels,
    trackLength,
    frameOffsets,
    windowSize,
    bandBinRanges,
}: TrackEnvelopeInput): Float64Array[] {
    const bandCount = bandBinRanges.length;
    const frameCount = frameOffsets.length;
    const envelopes = Array.from({ length: bandCount }, () => new Float64Array(frameCount));
    if (channels.length === 0 || trackLength <= 0 || frameCount === 0) {
        return envelopes;
    }

    const nyquistBin = windowSize >> 1;

    for (let frameIndex = 0; frameIndex < frameCount; frameIndex++) {
        const offset = frameOffsets[frameIndex] ?? 0;
        const validLength = Math.min(windowSize, trackLength - offset);
        if (validLength <= 0) {
            continue;
        }
        const windowEnergy = hannEnergySum(validLength);
        if (windowEnergy <= 0) {
            continue;
        }
        const frameScale = 1 / (windowSize * windowEnergy * channels.length);

        for (const channel of channels) {
            const spectrum = computeFrameMagnitudeSpectrum({
                channel,
                offset,
                windowLength: validLength,
                fftSize: windowSize,
            });
            accumulateFrameBands({ spectrum, envelopes, bandBinRanges, frameIndex, frameScale, nyquistBin });
        }
    }

    return envelopes;
}

function powerToDbfs(power: number): number {
    if (!Number.isFinite(power) || power <= AUDIBLE_FLOOR_POWER) {
        return AUDIBLE_FLOOR_DBFS;
    }
    return 10 * Math.log10(power);
}

function computeLoudnessWeight(meanPower: number): number {
    const db = powerToDbfs(meanPower);
    const normalized = (db - AUDIBLE_FLOOR_DBFS) / (FULL_LOUDNESS_DBFS - AUDIBLE_FLOOR_DBFS);
    return Math.min(1, Math.max(0, normalized));
}

function compareConflicts(a: CrossTrackMaskingConflict, b: CrossTrackMaskingConflict): number {
    if (b.overlapScore !== a.overlapScore) {
        return b.overlapScore - a.overlapScore;
    }
    const idA = a.trackAId.localeCompare(b.trackAId);
    if (idA !== 0) {
        return idA;
    }
    const idB = a.trackBId.localeCompare(b.trackBId);
    if (idB !== 0) {
        return idB;
    }
    return a.bandCenterHz - b.bandCenterHz;
}

function buildFrameOffsets(maxLength: number, windowSize: number, hopSize: number): number[] {
    if (maxLength <= windowSize) {
        return [0];
    }
    const frameOffsets: number[] = [];
    for (let offset = 0; offset + windowSize <= maxLength; offset += hopSize) {
        frameOffsets.push(offset);
    }
    const finalStart = maxLength - windowSize;
    if (finalStart > (frameOffsets[frameOffsets.length - 1] ?? 0)) {
        frameOffsets.push(finalStart);
    }
    return frameOffsets;
}

type PairBandConflictInput = {
    readonly trackA: AnalyzeCrossTrackMaskingInput['tracks'][number];
    readonly trackB: AnalyzeCrossTrackMaskingInput['tracks'][number];
    readonly bandIndex: number;
    readonly envA: Float64Array;
    readonly envB: Float64Array;
    readonly frameCount: number;
};

function accumulateBandOverlap(envA: Float64Array, envB: Float64Array, frameCount: number) {
    let unionActiveFrames = 0;
    let simultaneousFrames = 0;
    let minEnergySum = 0;
    let maxEnergySum = 0;
    let simultaneousEnergyA = 0;
    let simultaneousEnergyB = 0;
    let deltaDbSum = 0;

    for (let frame = 0; frame < frameCount; frame++) {
        const pA = envA[frame] ?? 0;
        const pB = envB[frame] ?? 0;
        const activeA = pA > AUDIBLE_FLOOR_POWER;
        const activeB = pB > AUDIBLE_FLOOR_POWER;

        if (!activeA && !activeB) {
            continue;
        }
        unionActiveFrames++;
        maxEnergySum += Math.max(pA, pB);

        if (activeA && activeB) {
            simultaneousFrames++;
            minEnergySum += Math.min(pA, pB);
            simultaneousEnergyA += pA;
            simultaneousEnergyB += pB;
            deltaDbSum += Math.abs(powerToDbfs(pA) - powerToDbfs(pB));
        }
    }

    return {
        unionActiveFrames,
        simultaneousFrames,
        minEnergySum,
        maxEnergySum,
        simultaneousEnergyA,
        simultaneousEnergyB,
        deltaDbSum,
    };
}

function evaluatePairBandConflict({
    trackA,
    trackB,
    bandIndex,
    envA,
    envB,
    frameCount,
}: PairBandConflictInput): CrossTrackMaskingConflict | null {
    const band = ISO_THIRD_OCTAVE_BANDS[bandIndex];
    if (!band) {
        return null;
    }

    const stats = accumulateBandOverlap(envA, envB, frameCount);
    if (stats.simultaneousFrames === 0 || stats.unionActiveFrames === 0 || stats.maxEnergySum <= 0) {
        return null;
    }

    const simultaneousFrameRatio = stats.simultaneousFrames / stats.unionActiveFrames;
    const overlapRatio = Math.min(1, Math.max(0, stats.minEnergySum / stats.maxEnergySum));
    const meanSimultaneousPower =
        (stats.simultaneousEnergyA + stats.simultaneousEnergyB) / (2 * stats.simultaneousFrames);
    const loudnessWeight = computeLoudnessWeight(meanSimultaneousPower);
    const overlapScore = Math.min(1, Math.max(0, overlapRatio * (0.5 + 0.5 * simultaneousFrameRatio) * loudnessWeight));

    if (!Number.isFinite(overlapScore) || overlapScore < MIN_REPORTABLE_OVERLAP_SCORE) {
        return null;
    }

    const averageDeltaDb = stats.deltaDbSum / stats.simultaneousFrames;
    const dominantTrackId = stats.simultaneousEnergyB > stats.simultaneousEnergyA ? trackB.trackId : trackA.trackId;

    return {
        trackAId: trackA.trackId,
        trackAName: trackA.name,
        trackBId: trackB.trackId,
        trackBName: trackB.name,
        bandCenterHz: band.centerHz,
        bandLabel: band.label,
        overlapScore,
        overlapRatio,
        simultaneousFrameRatio,
        dominantTrackId,
        averageDeltaDb: Number.isFinite(averageDeltaDb) ? averageDeltaDb : 0,
    };
}

function collectPairConflicts(
    tracks: AnalyzeCrossTrackMaskingInput['tracks'],
    trackEnvelopes: readonly Float64Array[][],
    frameCount: number
): CrossTrackMaskingConflict[] {
    const conflicts: CrossTrackMaskingConflict[] = [];

    for (let i = 0; i < tracks.length; i++) {
        const trackA = tracks[i];
        const envAAll = trackEnvelopes[i];
        if (!trackA || !envAAll) {
            continue;
        }

        for (let j = i + 1; j < tracks.length; j++) {
            const trackB = tracks[j];
            const envBAll = trackEnvelopes[j];
            if (!trackB || !envBAll) {
                continue;
            }

            for (let bandIndex = 0; bandIndex < ISO_THIRD_OCTAVE_BANDS.length; bandIndex++) {
                const envA = envAAll[bandIndex];
                const envB = envBAll[bandIndex];
                if (!envA || !envB) {
                    continue;
                }
                const conflict = evaluatePairBandConflict({ trackA, trackB, bandIndex, envA, envB, frameCount });
                if (conflict) {
                    conflicts.push(conflict);
                }
            }
        }
    }

    return conflicts;
}

export function computeCrossTrackMasking({
    tracks,
    windowSize: requestedWindowSize,
    hopSize: requestedHopSize,
    maxConflicts: requestedMaxConflicts,
}: AnalyzeCrossTrackMaskingInput): CrossTrackMaskingResult {
    const windowSize = resolveWindowSize(requestedWindowSize);
    const hopSize = resolveHopSize(requestedHopSize, windowSize);
    const maxConflicts = resolveMaxConflicts(requestedMaxConflicts);

    const sampleRate = tracks[0]?.buffer.sampleRate ?? 48000;
    const safeSampleRate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48000;
    const maxLength = tracks.reduce((max, track) => Math.max(max, track.buffer.length), 0);

    if (tracks.length < 2 || maxLength <= 0) {
        return {
            conflicts: [],
            analyzedTrackCount: tracks.length,
            frameCount: 0,
            windowSize,
            hopSize,
            sampleRate: safeSampleRate,
        };
    }

    const frameOffsets = buildFrameOffsets(maxLength, windowSize, hopSize);
    const bandBinRanges = buildBandBinRanges(safeSampleRate, windowSize);
    const trackEnvelopes = tracks.map((track) =>
        computeTrackBandEnvelopes({
            channels: readRenderChannels(track.buffer),
            trackLength: track.buffer.length,
            frameOffsets,
            windowSize,
            bandBinRanges,
        })
    );

    const conflicts = collectPairConflicts(tracks, trackEnvelopes, frameOffsets.length);
    conflicts.sort(compareConflicts);

    return {
        conflicts: conflicts.slice(0, maxConflicts),
        analyzedTrackCount: tracks.length,
        frameCount: frameOffsets.length,
        windowSize,
        hopSize,
        sampleRate: safeSampleRate,
    };
}
