import { measureClicks, measureDiscontinuities, type ClickMetrics, type DiscontinuityMetrics } from './clickMetrics';
import { mixToMono, type Channels } from './dsp';
import { measureLevels } from './levelMetrics';
import { measureLoudnessMetrics, type ShortTermPoint } from './loudnessMetrics';
import { measureNonFinite, replaceNonFinite, type NonFiniteMetrics } from './nonFiniteMetrics';
import { measureOnsets, type OnsetMetrics } from './onsetMetrics';
import {
    measureClipping,
    measureDcOffset,
    measureSamplePeakDbfs,
    type ClippingMetrics,
    type DcOffsetMetrics,
} from './peakMetrics';
import { measureSilence, type SilenceMetrics } from './silenceMetrics';
import { measureStereo, type StereoMetrics } from './stereoMetrics';

import type { Comparison } from './compareSignals';

export const REPORT_SCHEMA = 'sourdaw.listen-report/v1';

export type ListenReport = {
    schema: typeof REPORT_SCHEMA;
    title: string | null;
    inputPath: string;
    inputSha256: string;
    sampleRate: number;
    channels: number;
    durationSeconds: number;
    integratedLufs: number | null;
    momentaryMaxLufs: number | null;
    shortTermMaxLufs: number | null;
    truePeakDbtp: number;
    samplePeakDbfs: number;
    shortTermSeries: ShortTermPoint[];
    /** NaN or infinite samples in the capture; any is a failure, see `nonFiniteResult`. */
    nonFinite: NonFiniteMetrics;
    clipping: ClippingMetrics;
    dcOffset: DcOffsetMetrics;
    dcOffsetDbfs: number;
    clicks: ClickMetrics;
    discontinuities: DiscontinuityMetrics;
    silenceGaps: SilenceMetrics;
    stereo: StereoMetrics | null;
    noiseFloorDbfs: number | null;
    tailSeconds: number | null;
    endLevelDbfs: number;
    onsets: OnsetMetrics;
    comparison: (Comparison & { referencePath: string }) | null;
};

export type SignalInput = {
    channels: Channels;
    length: number;
    sampleRate: number;
    inputPath: string;
    inputSha256: string;
    title: string | null;
};

export function analyzeSignal(input: SignalInput): ListenReport {
    const { length, sampleRate } = input;
    const nonFinite = measureNonFinite(input.channels, length, sampleRate);
    const channels = replaceNonFinite(input.channels, length);
    const mid = mixToMono(channels, length);
    const loudness = measureLoudnessMetrics(channels, length, sampleRate);
    const levels = measureLevels(mid, sampleRate);
    const dcOffset = measureDcOffset(channels, length);
    return {
        schema: REPORT_SCHEMA,
        title: input.title,
        inputPath: input.inputPath,
        inputSha256: input.inputSha256,
        sampleRate,
        channels: channels.length,
        durationSeconds: length / sampleRate,
        nonFinite,
        ...loudness,
        samplePeakDbfs: measureSamplePeakDbfs(channels, length),
        clipping: measureClipping(channels, length, sampleRate),
        dcOffset,
        dcOffsetDbfs: dcOffset.maxDbfs,
        clicks: measureClicks(channels, length, sampleRate),
        discontinuities: measureDiscontinuities(channels, length, sampleRate),
        silenceGaps: measureSilence(channels, length, sampleRate),
        stereo: measureStereo(channels, length, sampleRate),
        ...levels,
        onsets: measureOnsets(mid, sampleRate),
        comparison: null,
    };
}
