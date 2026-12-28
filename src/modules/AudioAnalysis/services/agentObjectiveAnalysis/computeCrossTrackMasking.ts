import {
    type AnalyzeCrossTrackMaskingInput,
    type CrossTrackMaskingConflict,
    type CrossTrackMaskingResult,
} from '../../models/RelationalMixDiagnosticsTypes';

import { computeFrameMagnitudeSpectrum, createFrameMagnitudeSpectrumWorkspace } from './fftSpectrum';
import { hannEnergySum } from './hannWindowEnergy';
import { readRenderChannels } from './readRenderChannels';
import { type BandBinRange, buildThirdOctaveBinRanges, ISO_THIRD_OCTAVE_BANDS } from './thirdOctaveBands';

const DEFAULT_WINDOW_SIZE = 8192;
const MIN_WINDOW_SIZE = 512;
const MAX_WINDOW_SIZE = 16384;
const DEFAULT_MAX_CONFLICTS = 20;
const AUDIBLE_FLOOR_DBFS = -60;
const AUDIBLE_FLOOR_POWER = 10 ** (AUDIBLE_FLOOR_DBFS / 10);
const FULL_LOUDNESS_DBFS = -18;
const MIN_REPORTABLE_OVERLAP_SCORE = 0.05;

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

function safeRate(sampleRate: number | undefined): number {
    return sampleRate !== undefined && Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48000;
}

type TrackEnvelopeInput = {
    readonly channels: readonly Float32Array[];
    readonly trackLength: number;
    readonly trackSampleRate: number;
    readonly frameTimesSec: readonly number[];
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
    trackSampleRate,
    frameTimesSec,
    windowSize,
    bandBinRanges,
}: TrackEnvelopeInput): Float64Array[] {
    const bandCount = bandBinRanges.length;
    const frameCount = frameTimesSec.length;
    const envelopes = Array.from({ length: bandCount }, () => new Float64Array(frameCount));
    if (channels.length === 0 || trackLength <= 0 || frameCount === 0) {
        return envelopes;
    }

    const nyquistBin = windowSize >> 1;
    const workspace = createFrameMagnitudeSpectrumWorkspace(windowSize);

    for (let frameIndex = 0; frameIndex < frameCount; frameIndex++) {
        const frameTimeSec = frameTimesSec[frameIndex] ?? 0;
        const offset = Math.round(frameTimeSec * trackSampleRate);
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
            const spectrum = computeFrameMagnitudeSpectrum(
                {
                    channel,
                    offset,
                    windowLength: validLength,
                    fftSize: windowSize,
                },
                workspace
            );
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

function buildFrameTimesSec(maxDurationSec: number, windowSec: number, hopSec: number): number[] {
    if (maxDurationSec <= windowSec) {
        return [0];
    }
    const frameTimes: number[] = [];
    for (let timeSec = 0; timeSec + windowSec <= maxDurationSec + 1e-9; timeSec += hopSec) {
        frameTimes.push(timeSec);
    }
    const finalStart = maxDurationSec - windowSec;
    const lastTime = frameTimes[frameTimes.length - 1] ?? 0;
    if (finalStart > lastTime + 1e-6) {
        frameTimes.push(finalStart);
    }
    return frameTimes;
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

    const safeSampleRate = safeRate(tracks[0]?.buffer.sampleRate);
    const maxDurationSec = tracks.reduce(
        (max, track) => Math.max(max, track.buffer.length / safeRate(track.buffer.sampleRate)),
        0
    );

    if (tracks.length < 2 || maxDurationSec <= 0) {
        return {
            conflicts: [],
            analyzedTrackCount: tracks.length,
            frameCount: 0,
            windowSize,
            hopSize,
            sampleRate: safeSampleRate,
        };
    }

    const frameTimesSec = buildFrameTimesSec(maxDurationSec, windowSize / safeSampleRate, hopSize / safeSampleRate);
    const trackEnvelopes = tracks.map((track) => {
        const trackSampleRate = safeRate(track.buffer.sampleRate);
        return computeTrackBandEnvelopes({
            channels: readRenderChannels(track.buffer),
            trackLength: track.buffer.length,
            trackSampleRate,
            frameTimesSec,
            windowSize,
            bandBinRanges: buildThirdOctaveBinRanges(trackSampleRate, windowSize),
        });
    });

    const conflicts = collectPairConflicts(tracks, trackEnvelopes, frameTimesSec.length);
    conflicts.sort(compareConflicts);

    return {
        conflicts: conflicts.slice(0, maxConflicts),
        analyzedTrackCount: tracks.length,
        frameCount: frameTimesSec.length,
        windowSize,
        hopSize,
        sampleRate: safeSampleRate,
    };
}
