/**
 * Private types for high-resolution 1/3-octave spectral profiling, time-aware
 * cross-track frequency masking, and whole-mix relational diagnostics.
 *
 * Every output type is 100% JSON-serializable, free of `AudioBuffer` or vendor
 * runtime handles, and contains only finite numbers or explicit `null`s.
 */

export type ThirdOctaveBandReading = {
    readonly centerHz: number;
    readonly label: string;
    readonly lowHz: number;
    readonly highHz: number;
    readonly levelDbfs: number;
    readonly relativeEnergy: number;
};

export type ThirdOctaveProfileResult = {
    readonly silent: boolean;
    readonly sampleRate: number;
    readonly fftSize: 8192;
    readonly bands: readonly ThirdOctaveBandReading[];
    readonly spectralTiltDbPerOctave: number;
    readonly spectralFlatness: number;
    readonly peakBandHz: number | null;
};

export type CrossTrackMaskingTrackInput = {
    readonly trackId: string;
    readonly name: string;
    readonly role?: string;
    readonly buffer: AudioBuffer;
};

export type AnalyzeCrossTrackMaskingInput = {
    readonly tracks: readonly CrossTrackMaskingTrackInput[];
    readonly windowSize?: number;
    readonly hopSize?: number;
    readonly maxConflicts?: number;
};

export type CrossTrackMaskingConflict = {
    readonly trackAId: string;
    readonly trackAName: string;
    readonly trackBId: string;
    readonly trackBName: string;
    readonly bandCenterHz: number;
    readonly bandLabel: string;
    readonly overlapScore: number;
    readonly overlapRatio: number;
    readonly simultaneousFrameRatio: number;
    readonly dominantTrackId: string;
    readonly averageDeltaDb: number;
};

export type CrossTrackMaskingResult = {
    readonly conflicts: readonly CrossTrackMaskingConflict[];
    readonly analyzedTrackCount: number;
    readonly frameCount: number;
    readonly windowSize: number;
    readonly hopSize: number;
    readonly sampleRate: number;
};

export type RelationalMixTrackInput = {
    readonly trackId: string;
    readonly name: string;
    readonly role?: string;
    readonly gainDb?: number;
    readonly pan?: number;
    readonly sendCount?: number;
    readonly buffer: AudioBuffer;
};

export type RelationalMixSectionInput = {
    readonly sectionId: string;
    readonly label?: string;
    readonly startSec: number;
    readonly endSec: number;
};

export type AnalyzeRelationalMixDiagnosticsInput = {
    readonly tracks: readonly RelationalMixTrackInput[];
    readonly masterBuffer?: AudioBuffer;
    readonly sections?: readonly RelationalMixSectionInput[];
    readonly maxMaskingConflicts?: number;
};

export type RelationalSectionSummary = {
    readonly sectionId: string;
    readonly label: string;
    readonly startSec: number;
    readonly endSec: number;
    readonly silent: boolean;
    readonly integratedLufs: number | null;
    readonly rmsDbfs: number | null;
    readonly crestFactorDb: number | null;
    readonly deltaFromTrackRmsDb: number | null;
    readonly deltaFromTrackLufs: number | null;
};

export type RelationalAudioMetricsSummary = {
    readonly silent: boolean;
    readonly integratedLufs: number | null;
    readonly truePeakDbtp: number | null;
    readonly rmsDbfs: number | null;
    readonly crestFactorDb: number | null;
    readonly stereoCorrelation: number | null;
    readonly sideEnergyFraction: number | null;
    readonly lowFrequencyStereoContent: number | null;
    readonly spectralCentroidHz: number | null;
    readonly spectralRolloffHz: number | null;
    readonly spectralFlatness: number;
    readonly thirdOctaveProfile: ThirdOctaveProfileResult;
    readonly sections: readonly RelationalSectionSummary[];
};

export type RelationalTrackSummary = RelationalAudioMetricsSummary & {
    readonly trackId: string;
    readonly name: string;
    readonly role: string | null;
    readonly gainDb: number | null;
    readonly pan: number | null;
    readonly sendCount: number | null;
};

export type LoudnessRankingEntry = {
    readonly trackId: string;
    readonly name: string;
    readonly role: string | null;
    readonly integratedLufs: number | null;
    readonly rmsDbfs: number | null;
    readonly relativeToLoudestDb: number;
    readonly relativeToMixAverageDb: number;
};

export type PanSpreadSummary = {
    readonly leftCount: number;
    readonly centerCount: number;
    readonly rightCount: number;
    readonly minPan: number;
    readonly maxPan: number;
    readonly averagePan: number;
};

export type LowEndMonoWarning = {
    readonly trackId: string;
    readonly name: string;
    readonly lowFrequencyStereoContent: number;
    readonly stereoCorrelation: number | null;
};

export type RelationalMixBalanceSummary = {
    readonly loudnessRanking: readonly LoudnessRankingEntry[];
    readonly loudnessRankingMetric: 'lufs' | 'rms' | null;
    readonly panSpread: PanSpreadSummary;
    readonly lowEndMonoWarnings: readonly LowEndMonoWarning[];
    readonly master: RelationalAudioMetricsSummary | null;
};

export type RelationalMixDiagnosticsResult = {
    readonly tracks: readonly RelationalTrackSummary[];
    readonly mixBalance: RelationalMixBalanceSummary;
    readonly maskingHotspots: readonly CrossTrackMaskingConflict[];
};
