import { measureIntegratedLoudness } from '#/utils/audioMetering/measureIntegratedLoudness';
import { measureTruePeak } from '#/utils/audioMetering/measureTruePeak';

import {
    type AnalyzeRelationalMixDiagnosticsInput,
    type LoudnessRankingEntry,
    type LowEndMonoWarning,
    type PanSpreadSummary,
    type RelationalAudioMetricsSummary,
    type RelationalMixDiagnosticsResult,
    type RelationalMixSectionInput,
    type RelationalSectionSummary,
    type RelationalTrackSummary,
} from '../../models/RelationalMixDiagnosticsTypes';

import { computeCrossTrackMasking } from './computeCrossTrackMasking';
import { computeThirdOctaveProfile } from './computeThirdOctaveProfile';
import { measureRenderLevels, RENDER_SILENCE_LINEAR } from './measureRenderLevels';
import { measureRenderSpectrum } from './measureRenderSpectrum';
import { measureRenderStereo } from './measureRenderStereo';
import { readRenderChannels } from './readRenderChannels';

const CENTER_PAN_THRESHOLD = 0.05;
const LOW_END_STEREO_WARNING_THRESHOLD = 0.15;
const LOW_END_AUDIBLE_ENERGY_THRESHOLD = 0.05;
const LOW_END_MAX_CENTER_HZ = 125;

function finiteOrNull(value: number | null | undefined): number | null {
    if (value === null || value === undefined || !Number.isFinite(value)) {
        return null;
    }
    return value;
}

type AnalyzeSectionInput = {
    readonly channels: readonly Float32Array[];
    readonly length: number;
    readonly sampleRate: number;
    readonly section: RelationalMixSectionInput;
    readonly trackRmsDbfs: number | null;
    readonly trackIntegratedLufs: number | null;
};

function silentSectionSummary(
    section: RelationalMixSectionInput,
    startSec: number,
    endSec: number
): RelationalSectionSummary {
    return {
        sectionId: section.sectionId,
        label: section.label ?? section.sectionId,
        startSec,
        endSec,
        silent: true,
        integratedLufs: null,
        rmsDbfs: null,
        crestFactorDb: null,
        deltaFromTrackRmsDb: null,
        deltaFromTrackLufs: null,
    };
}

function deltaOrNull(a: number | null, b: number | null): number | null {
    return a !== null && b !== null ? a - b : null;
}

function analyzeSection({
    channels,
    length,
    sampleRate,
    section,
    trackRmsDbfs,
    trackIntegratedLufs,
}: AnalyzeSectionInput): RelationalSectionSummary {
    const startSec = Number.isFinite(section.startSec) ? Math.max(0, section.startSec) : 0;
    const endSec = Number.isFinite(section.endSec) ? Math.max(startSec, section.endSec) : startSec;
    const startFrame = Math.min(length, Math.max(0, Math.round(startSec * sampleRate)));
    const endFrame = Math.min(length, Math.max(startFrame, Math.round(endSec * sampleRate)));
    const sliceLength = endFrame - startFrame;

    if (sliceLength <= 0 || channels.length === 0) {
        return silentSectionSummary(section, startSec, endSec);
    }

    const slicedChannels = channels.map((channel) => channel.subarray(startFrame, endFrame));
    const levels = measureRenderLevels({ channels: slicedChannels, length: sliceLength, sampleRate });
    if (levels.peak <= RENDER_SILENCE_LINEAR) {
        return silentSectionSummary(section, startSec, endSec);
    }

    const integratedLufs = finiteOrNull(
        measureIntegratedLoudness({ channels: slicedChannels, length: sliceLength, sampleRate })
    );
    const rmsDbfs = finiteOrNull(levels.rmsDbfs);
    const samplePeakDbfs = finiteOrNull(levels.samplePeakDbfs);

    return {
        sectionId: section.sectionId,
        label: section.label ?? section.sectionId,
        startSec,
        endSec,
        silent: false,
        integratedLufs,
        rmsDbfs,
        crestFactorDb: deltaOrNull(samplePeakDbfs, rmsDbfs),
        deltaFromTrackRmsDb: deltaOrNull(rmsDbfs, trackRmsDbfs),
        deltaFromTrackLufs: deltaOrNull(integratedLufs, trackIntegratedLufs),
    };
}

function summarizeAudioBuffer(
    buffer: AudioBuffer,
    sections: readonly RelationalMixSectionInput[]
): RelationalAudioMetricsSummary {
    const channels = readRenderChannels(buffer);
    const { length, sampleRate } = buffer;
    const levels = measureRenderLevels({ channels, length, sampleRate });
    const silent = levels.peak <= RENDER_SILENCE_LINEAR;

    const thirdOctaveProfile = computeThirdOctaveProfile({ channels, length, sampleRate });

    if (silent) {
        return {
            silent: true,
            integratedLufs: null,
            truePeakDbtp: null,
            rmsDbfs: null,
            crestFactorDb: null,
            stereoCorrelation: null,
            sideEnergyFraction: null,
            lowFrequencyStereoContent: null,
            spectralCentroidHz: null,
            spectralRolloffHz: null,
            spectralFlatness: 0,
            thirdOctaveProfile,
            sections: sections.map((section) =>
                analyzeSection({
                    channels,
                    length,
                    sampleRate,
                    section,
                    trackRmsDbfs: null,
                    trackIntegratedLufs: null,
                })
            ),
        };
    }

    const integratedLufs = finiteOrNull(measureIntegratedLoudness({ channels, length, sampleRate }));
    const truePeakLinear = measureTruePeak({ channels, length });
    const truePeakDbtp = truePeakLinear > 0 ? finiteOrNull(20 * Math.log10(truePeakLinear)) : null;
    const rmsDbfs = finiteOrNull(levels.rmsDbfs);
    const samplePeakDbfs = finiteOrNull(levels.samplePeakDbfs);
    const crestFactorDb = samplePeakDbfs !== null && rmsDbfs !== null ? samplePeakDbfs - rmsDbfs : null;

    const left = channels[0];
    const right = channels[1];
    const stereo = left && right ? measureRenderStereo({ left, right, length, sampleRate }) : null;
    const spectrum = measureRenderSpectrum({ channels, length, sampleRate });

    return {
        silent: false,
        integratedLufs,
        truePeakDbtp,
        rmsDbfs,
        crestFactorDb,
        stereoCorrelation: stereo ? finiteOrNull(stereo.correlation) : null,
        sideEnergyFraction: stereo ? finiteOrNull(stereo.sideEnergyFraction) : null,
        lowFrequencyStereoContent: stereo ? finiteOrNull(stereo.lowFrequencyStereoContent) : null,
        spectralCentroidHz: spectrum ? finiteOrNull(spectrum.centroidHz) : null,
        spectralRolloffHz: spectrum ? finiteOrNull(spectrum.rolloffHz) : null,
        spectralFlatness: thirdOctaveProfile.spectralFlatness,
        thirdOctaveProfile,
        sections: sections.map((section) =>
            analyzeSection({
                channels,
                length,
                sampleRate,
                section,
                trackRmsDbfs: rmsDbfs,
                trackIntegratedLufs: integratedLufs,
            })
        ),
    };
}

function buildLoudnessRanking(tracks: readonly RelationalTrackSummary[]): {
    readonly loudnessRanking: readonly LoudnessRankingEntry[];
    readonly loudnessRankingMetric: 'lufs' | 'rms' | null;
} {
    const nonSilent = tracks.filter((track) => !track.silent);
    if (nonSilent.length === 0) {
        return { loudnessRanking: [], loudnessRankingMetric: null };
    }

    const useLufs = nonSilent.every((track) => track.integratedLufs !== null);
    const metric: 'lufs' | 'rms' = useLufs ? 'lufs' : 'rms';

    const scored: { track: RelationalTrackSummary; score: number }[] = [];
    for (const track of nonSilent) {
        const score = useLufs ? track.integratedLufs : track.rmsDbfs;
        if (score !== null) {
            scored.push({ track, score });
        }
    }

    scored.sort((a, b) => {
        if (b.score !== a.score) {
            return b.score - a.score;
        }
        return a.track.trackId.localeCompare(b.track.trackId);
    });

    const top = scored[0];
    if (!top) {
        return { loudnessRanking: [], loudnessRankingMetric: null };
    }

    const loudest = top.score;
    const average = scored.reduce((sum, entry) => sum + entry.score, 0) / scored.length;

    return {
        loudnessRankingMetric: metric,
        loudnessRanking: scored.map(({ track, score }) => ({
            trackId: track.trackId,
            name: track.name,
            role: track.role,
            integratedLufs: track.integratedLufs,
            rmsDbfs: track.rmsDbfs,
            relativeToLoudestDb: score - loudest,
            relativeToMixAverageDb: score - average,
        })),
    };
}

function buildPanSpread(tracks: readonly RelationalTrackSummary[]): PanSpreadSummary {
    const pans = tracks.map((track) => track.pan).filter((pan): pan is number => pan !== null);
    const firstPan = pans[0];
    if (firstPan === undefined) {
        return {
            leftCount: 0,
            centerCount: 0,
            rightCount: 0,
            minPan: 0,
            maxPan: 0,
            averagePan: 0,
        };
    }

    let leftCount = 0;
    let centerCount = 0;
    let rightCount = 0;
    let minPan = firstPan;
    let maxPan = firstPan;
    let sum = 0;

    for (const pan of pans) {
        if (pan < -CENTER_PAN_THRESHOLD) {
            leftCount++;
        } else if (pan > CENTER_PAN_THRESHOLD) {
            rightCount++;
        } else {
            centerCount++;
        }
        if (pan < minPan) {
            minPan = pan;
        }
        if (pan > maxPan) {
            maxPan = pan;
        }
        sum += pan;
    }

    return {
        leftCount,
        centerCount,
        rightCount,
        minPan,
        maxPan,
        averagePan: sum / pans.length,
    };
}

function buildLowEndMonoWarnings(tracks: readonly RelationalTrackSummary[]): readonly LowEndMonoWarning[] {
    const warnings: LowEndMonoWarning[] = [];

    for (const track of tracks) {
        if (
            track.silent ||
            track.lowFrequencyStereoContent === null ||
            track.lowFrequencyStereoContent <= LOW_END_STEREO_WARNING_THRESHOLD
        ) {
            continue;
        }

        const lowEndEnergy = track.thirdOctaveProfile.bands
            .filter((band) => band.centerHz <= LOW_END_MAX_CENTER_HZ)
            .reduce((sum, band) => sum + band.relativeEnergy, 0);

        if (lowEndEnergy < LOW_END_AUDIBLE_ENERGY_THRESHOLD) {
            continue;
        }

        warnings.push({
            trackId: track.trackId,
            name: track.name,
            lowFrequencyStereoContent: track.lowFrequencyStereoContent,
            stereoCorrelation: track.stereoCorrelation,
        });
    }

    return warnings;
}

export function computeRelationalMixDiagnostics({
    tracks,
    masterBuffer,
    sections = [],
    maxMaskingConflicts,
}: AnalyzeRelationalMixDiagnosticsInput): RelationalMixDiagnosticsResult {
    const trackSummaries: RelationalTrackSummary[] = tracks.map((track) => {
        const audioSummary = summarizeAudioBuffer(track.buffer, sections);
        return {
            trackId: track.trackId,
            name: track.name,
            role: track.role ?? null,
            gainDb: finiteOrNull(track.gainDb),
            pan: finiteOrNull(track.pan),
            sendCount: finiteOrNull(track.sendCount),
            ...audioSummary,
        };
    });

    const masterSummary = masterBuffer ? summarizeAudioBuffer(masterBuffer, sections) : null;
    const masking = computeCrossTrackMasking({
        tracks,
        maxConflicts: maxMaskingConflicts,
    });

    const { loudnessRanking, loudnessRankingMetric } = buildLoudnessRanking(trackSummaries);

    return {
        tracks: trackSummaries,
        mixBalance: {
            loudnessRanking,
            loudnessRankingMetric,
            panSpread: buildPanSpread(trackSummaries),
            lowEndMonoWarnings: buildLowEndMonoWarnings(trackSummaries),
            master: masterSummary,
        },
        maskingHotspots: masking.conflicts,
    };
}
