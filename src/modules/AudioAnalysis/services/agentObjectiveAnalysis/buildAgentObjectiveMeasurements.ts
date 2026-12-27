import { measureIntegratedLoudness } from '#/utils/audioMetering/measureIntegratedLoudness';
import { measureMaxWindowedLoudness } from '#/utils/audioMetering/measureMaxWindowedLoudness';
import { measureTruePeak } from '#/utils/audioMetering/measureTruePeak';

import {
    type AgentObjectiveMetricEntry,
    type AgentObjectiveMetricId,
    type AgentObjectiveMetricUnavailableReason,
    type AgentObjectiveMetricUnit,
    type AgentObjectiveMetricValue,
} from '../../models/AgentObjectiveAnalysisTypes';

import { measureRenderLevels, RENDER_SILENCE_LINEAR, type RenderLevelReadings } from './measureRenderLevels';
import { measureRenderSpectrum, MIN_SPECTRUM_FRAME } from './measureRenderSpectrum';
import { measureRenderStereo } from './measureRenderStereo';

/**
 * Every metric of one receipt, measured from the render's samples.
 *
 * The record is total by construction: each id is present in every receipt,
 * carrying either a number this build read or the reason it could not read one.
 * Nothing here falls back to a plausible figure, because a receipt exists to be
 * cited and an inferred number cannot be told from a measured one once quoted.
 */

/** BS.1770 needs one 400 ms block; below that there is no loudness to report. */
const MINIMUM_LOUDNESS_SECONDS = 0.4;
/** EBU Tech 3341 short-term and momentary windows. */
const SHORT_TERM_WINDOW_SECONDS = 3;
const MOMENTARY_WINDOW_SECONDS = 0.4;
/**
 * `measureProgramAudio` fills its frame window with a stand-in rather than
 * refusing: a render below its 2048-sample frame window comes back with a
 * dynamic range of 0 because no frame was measured. That reads as a figure, so
 * the receipt refuses it at that length instead of publishing it.
 */
const DYNAMIC_RANGE_FRAMES = 2048;

export type BuildAgentObjectiveMeasurementsInput = {
    readonly channels: readonly Float32Array[];
    readonly length: number;
    readonly sampleRate: number;
    readonly durationSeconds: number;
    readonly onsetTimesSec: readonly number[];
    /** `measureProgramAudio` dynamic range, or null when it found no programme. */
    readonly dynamicRangeDb: number | null;
};

type MetricEntries<Id extends AgentObjectiveMetricId> = Record<Id, AgentObjectiveMetricEntry>;

type RenderMeasurementContext = BuildAgentObjectiveMeasurementsInput & {
    readonly levels: RenderLevelReadings;
    /**
     * Digital silence is a measured state, not a level: reporting -inf dBFS or a
     * K-weighted reading of nothing would invite a normalisation stage to act on it.
     */
    readonly silent: boolean;
};

function measured(
    unit: AgentObjectiveMetricUnit,
    value: AgentObjectiveMetricValue,
    confidence: 'exact' | 'estimated'
): AgentObjectiveMetricEntry {
    return { status: 'measured', metricVersion: 1, unit, value, confidence };
}

function unavailable(reason: AgentObjectiveMetricUnavailableReason): AgentObjectiveMetricEntry {
    return { status: 'unavailable', reason };
}

/**
 * A null integrated reading over material long enough to gate is programme the
 * BS.1770 absolute gate rejected, not silence: the render carries samples, they
 * are simply quieter than -70 LUFS. Silence is caught before this is reached.
 */
function integratedLoudnessEntry(lufs: number | null, durationSeconds: number): AgentObjectiveMetricEntry {
    if (lufs === null) {
        return unavailable(durationSeconds < MINIMUM_LOUDNESS_SECONDS ? 'too-short' : 'below-gate');
    }
    return measured('LUFS', lufs, 'exact');
}

/** A windowed maximum reads null only when the render is shorter than its window. */
function windowedLoudnessEntry(
    lufs: number | null,
    durationSeconds: number,
    windowSeconds: number
): AgentObjectiveMetricEntry {
    if (lufs === null) {
        return unavailable(durationSeconds < windowSeconds ? 'too-short' : 'silent');
    }
    return measured('LUFS', lufs, 'exact');
}

/** The frame-percentile estimate needs one whole frame; a shorter render has none. */
function dynamicRangeEntry(length: number, dynamicRangeDb: number | null): AgentObjectiveMetricEntry {
    if (length < DYNAMIC_RANGE_FRAMES) {
        return unavailable('too-short');
    }
    if (dynamicRangeDb === null) {
        return unavailable('silent');
    }
    return measured('dB', dynamicRangeDb, 'estimated');
}

type LoudnessMetricId =
    | 'samplePeak'
    | 'truePeak'
    | 'integratedLoudness'
    | 'shortTermLoudnessMax'
    | 'momentaryLoudnessMax'
    | 'rms'
    | 'crestFactor'
    | 'dynamicRangeEstimate';

function buildAmplitudeEntries({ levels, silent }: RenderMeasurementContext) {
    const silence = unavailable('silent');
    if (silent) {
        return {
            samplePeak: silence,
            rms: silence,
            crestFactor: silence,
        };
    }
    return {
        samplePeak: measured('dBFS', levels.samplePeakDbfs, 'exact'),
        rms: measured('dBFS', levels.rmsDbfs, 'exact'),
        crestFactor: measured('dB', levels.samplePeakDbfs - levels.rmsDbfs, 'exact'),
    };
}

function buildTruePeakEntry({ channels, length, silent }: RenderMeasurementContext): AgentObjectiveMetricEntry {
    if (silent) {
        return unavailable('silent');
    }
    return measured('dBTP', 20 * Math.log10(measureTruePeak({ channels, length })), 'exact');
}

function buildIntegratedEntry(context: RenderMeasurementContext): AgentObjectiveMetricEntry {
    if (context.silent) {
        return unavailable('silent');
    }
    return integratedLoudnessEntry(measureIntegratedLoudness(context), context.durationSeconds);
}

function buildWindowedEntry(context: RenderMeasurementContext, windowSeconds: number): AgentObjectiveMetricEntry {
    if (context.silent) {
        return unavailable('silent');
    }
    return windowedLoudnessEntry(
        measureMaxWindowedLoudness({ ...context, windowSeconds }),
        context.durationSeconds,
        windowSeconds
    );
}

function buildDynamicRangeEntry(context: RenderMeasurementContext): AgentObjectiveMetricEntry {
    if (context.silent) {
        return unavailable('silent');
    }
    return dynamicRangeEntry(context.length, context.dynamicRangeDb);
}

function buildLoudnessEntries(context: RenderMeasurementContext): MetricEntries<LoudnessMetricId> {
    const amplitude = buildAmplitudeEntries(context);
    return {
        samplePeak: amplitude.samplePeak,
        truePeak: buildTruePeakEntry(context),
        integratedLoudness: buildIntegratedEntry(context),
        shortTermLoudnessMax: buildWindowedEntry(context, SHORT_TERM_WINDOW_SECONDS),
        momentaryLoudnessMax: buildWindowedEntry(context, MOMENTARY_WINDOW_SECONDS),
        rms: amplitude.rms,
        crestFactor: amplitude.crestFactor,
        dynamicRangeEstimate: buildDynamicRangeEntry(context),
    };
}

type LevelMetricId = 'dcOffset' | 'clippingCount' | 'silentFraction' | 'tailTruncation';

function buildLevelEntries({ length, levels, silent }: RenderMeasurementContext): MetricEntries<LevelMetricId> {
    const tail = measured('boolean', levels.tailEnergetic, 'estimated');
    return {
        dcOffset: measured('ratio', levels.dcOffset, 'exact'),
        clippingCount: measured('count', levels.clippingCount, 'exact'),
        // A render with no frames has no silent fraction: the zero the frame
        // counter returns there means "no frames", not "no silence".
        silentFraction: length > 0 ? measured('ratio', levels.silentFraction, 'exact') : unavailable('too-short'),
        tailTruncation: silent ? unavailable('silent') : tail,
    };
}

type SpectralMetricId = 'spectralCentroid' | 'spectralRolloff' | 'frequencyBandEnergy';

/**
 * A silent render is silent at every length, so silence answers before length
 * here as it does everywhere else in this receipt. Below one analysis frame
 * there is nothing to transform. At or above one frame the transform reaches
 * every sample, including the ones past the last whole frame, so a render with
 * no reading is one whose frames hold nothing but a constant — a DC offset the
 * receipt reports as a level, carrying no sound for a spectrum to place. That
 * is silence at the frames that were measured rather than a length the
 * measurement cannot reach.
 */
function spectrumMissingReason(silent: boolean, length: number): AgentObjectiveMetricUnavailableReason {
    if (silent) {
        return 'silent';
    }
    return length < MIN_SPECTRUM_FRAME ? 'too-short' : 'silent';
}

function buildSpectralEntries(context: RenderMeasurementContext): MetricEntries<SpectralMetricId> {
    const { channels, length, sampleRate, silent } = context;
    const spectrum = silent ? null : measureRenderSpectrum({ channels, length, sampleRate });
    const missing = unavailable(spectrumMissingReason(silent, length));

    return {
        spectralCentroid: spectrum ? measured('hertz', spectrum.centroidHz, 'estimated') : missing,
        spectralRolloff: spectrum ? measured('hertz', spectrum.rolloffHz, 'estimated') : missing,
        frequencyBandEnergy: spectrum ? measured('ratio', spectrum.bandEnergy, 'estimated') : missing,
    };
}

type StereoMetricId = 'stereoCorrelation' | 'sideEnergyFraction' | 'lowFrequencyStereoContent';

function buildStereoEntries({
    channels,
    length,
    sampleRate,
    silent,
}: RenderMeasurementContext): MetricEntries<StereoMetricId> {
    const left = channels[0];
    const right = channels[1];
    const stereo = !silent && left && right ? measureRenderStereo({ left, right, length, sampleRate }) : null;
    /** One channel has no stereo relationship to report at any level. */
    const missing = channels.length < 2 ? unavailable('mono') : unavailable('silent');

    return {
        stereoCorrelation: stereo ? measured('correlation', stereo.correlation, 'exact') : missing,
        sideEnergyFraction: stereo ? measured('ratio', stereo.sideEnergyFraction, 'exact') : missing,
        lowFrequencyStereoContent: stereo ? measured('ratio', stereo.lowFrequencyStereoContent, 'estimated') : missing,
    };
}

type TransientMetricId = 'transientDensity' | 'onsetTimes';

function buildTransientEntries(context: RenderMeasurementContext): MetricEntries<TransientMetricId> {
    const { durationSeconds, onsetTimesSec, silent } = context;
    if (silent) {
        const silence = unavailable('silent');
        return { transientDensity: silence, onsetTimes: silence };
    }

    const onsetsPerSecond = durationSeconds > 0 ? onsetTimesSec.length / durationSeconds : 0;
    return {
        transientDensity: measured('per-second', onsetsPerSecond, 'estimated'),
        onsetTimes: measured('seconds', [...onsetTimesSec], 'estimated'),
    };
}

function measurementContext(input: BuildAgentObjectiveMeasurementsInput): RenderMeasurementContext {
    const { channels, length, sampleRate } = input;
    const levels = measureRenderLevels({ channels, length, sampleRate });
    return { ...input, levels, silent: levels.peak <= RENDER_SILENCE_LINEAR };
}

export function buildAgentObjectiveMeasurements(
    input: BuildAgentObjectiveMeasurementsInput
): Record<AgentObjectiveMetricId, AgentObjectiveMetricEntry> {
    const context = measurementContext(input);
    return {
        ...buildLoudnessEntries(context),
        ...buildLevelEntries(context),
        ...buildSpectralEntries(context),
        ...buildStereoEntries(context),
        ...buildTransientEntries(context),
        // The render alone cannot answer these: tempo alignment and gain
        // staging need the project the render came from, and phase, masking and
        // bus headroom need the individual tracks rather than their sum.
        tempoAlignment: unavailable('needs-project-state'),
        phasePolarity: unavailable('needs-multitrack'),
        interTrackMasking: unavailable('needs-multitrack'),
        busHeadroom: unavailable('needs-project-state'),
        gainStagingAnomalies: unavailable('needs-project-state'),
    };
}

function requestsAny(
    requested: ReadonlySet<AgentObjectiveMetricId>,
    family: readonly AgentObjectiveMetricId[]
): boolean {
    return family.some((metric) => requested.has(metric));
}

/** Related figures share their existing constructor; independent numerical work stays demand-driven. */
export function buildRequestedAgentObjectiveMeasurements(
    input: BuildAgentObjectiveMeasurementsInput,
    requested: ReadonlySet<AgentObjectiveMetricId>
): Partial<Record<AgentObjectiveMetricId, AgentObjectiveMetricEntry>> {
    const context = measurementContext(input);
    const measurements: Partial<Record<AgentObjectiveMetricId, AgentObjectiveMetricEntry>> = {};
    if (requestsAny(requested, ['samplePeak', 'rms', 'crestFactor'])) {
        Object.assign(measurements, buildAmplitudeEntries(context));
    }
    if (requested.has('truePeak')) {
        measurements.truePeak = buildTruePeakEntry(context);
    }
    if (requested.has('integratedLoudness')) {
        measurements.integratedLoudness = buildIntegratedEntry(context);
    }
    if (requested.has('shortTermLoudnessMax')) {
        measurements.shortTermLoudnessMax = buildWindowedEntry(context, SHORT_TERM_WINDOW_SECONDS);
    }
    if (requested.has('momentaryLoudnessMax')) {
        measurements.momentaryLoudnessMax = buildWindowedEntry(context, MOMENTARY_WINDOW_SECONDS);
    }
    if (requested.has('dynamicRangeEstimate')) {
        measurements.dynamicRangeEstimate = buildDynamicRangeEntry(context);
    }
    if (requestsAny(requested, ['dcOffset', 'clippingCount', 'silentFraction', 'tailTruncation'])) {
        Object.assign(measurements, buildLevelEntries(context));
    }
    if (requestsAny(requested, ['spectralCentroid', 'spectralRolloff', 'frequencyBandEnergy'])) {
        Object.assign(measurements, buildSpectralEntries(context));
    }
    if (requestsAny(requested, ['stereoCorrelation', 'sideEnergyFraction', 'lowFrequencyStereoContent'])) {
        Object.assign(measurements, buildStereoEntries(context));
    }
    if (requestsAny(requested, ['transientDensity', 'onsetTimes'])) {
        Object.assign(measurements, buildTransientEntries(context));
    }
    return measurements;
}
