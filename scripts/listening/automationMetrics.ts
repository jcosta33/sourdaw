/**
 * The measurements behind `change` and `step` expectations. Power is summed over all channels, so
 * content that lives only in the side signal counts.
 */

import { beatRangeSeconds, captureTimeline } from './beatWindow';
import { fft } from './fft';
import { FRAME_SIZE, hannWindow } from './spectrogram';

import type { Channels } from './dsp';
import type { AutomationMetric, Scenario, ScenarioExpectation } from './scenarioTypes';

/** Quieter level frames of a step series are clamped here, so a near-silent frame cannot run to -Infinity. */
const STEP_LEVEL_FLOOR_DB = -120;
const LEVEL_FRAME_SECONDS = 0.02;
const CENTROID_HOP = FRAME_SIZE / 2;
/** A two-level fit and a line are only told apart with at least this many frames. */
const MIN_SERIES_FRAMES = 4;

type Capture = { channels: Channels; length: number; sampleRate: number };
type Seconds = { from: number; to: number };
type Samples = { start: number; end: number };
type Measured<Value> = ({ ok: true } & Value) | { ok: false; reason: string };

export type AutomationResult =
    | { kind: 'unavailable'; reason: string }
    | { kind: 'change'; before: number; after: number; change: number; afterSeconds: number }
    | {
          kind: 'step';
          splitSeconds: number;
          predictedSeconds: number;
          change: number;
          /** Summed squared error of the best two-level fit and of a straight line, in metric units squared. */
          stepError: number;
          lineError: number;
      };

function samplesOf(capture: Capture, window: Seconds): Measured<Samples> {
    const start = Math.round(window.from * capture.sampleRate);
    const end = Math.round(window.to * capture.sampleRate);
    if (start < 0 || end > capture.length) {
        return {
            ok: false,
            reason: `reaches outside the captured audio (${window.from.toFixed(3)}-${window.to.toFixed(3)} s)`,
        };
    }
    if (end - start < FRAME_SIZE) {
        return { ok: false, reason: `is shorter than one ${FRAME_SIZE}-sample analysis frame` };
    }
    for (const channel of capture.channels) {
        if (!channel.subarray(start, end).every(Number.isFinite)) {
            return { ok: false, reason: 'holds non-finite samples' };
        }
    }
    return { ok: true, start, end };
}

/** Mean power per sample frame, summed over the channels. */
function meanPower(channels: Channels, { start, end }: Samples): number {
    let total = 0;
    for (const channel of channels) {
        for (let index = start; index < end; index++) {
            total += channel[index]! * channel[index]!;
        }
    }
    return total / (end - start);
}

/** Power-weighted spectral centroid over the Hann frames lying wholly inside the range; 0 when there is none. */
function centroidHz(capture: Capture, { start, end }: Samples): number {
    const window = hannWindow();
    const real = new Float64Array(FRAME_SIZE);
    const imag = new Float64Array(FRAME_SIZE);
    let weighted = 0;
    let total = 0;
    for (let from = start; from + FRAME_SIZE <= end; from += CENTROID_HOP) {
        for (const channel of capture.channels) {
            for (let n = 0; n < FRAME_SIZE; n++) {
                real[n] = channel[from + n]! * window[n]!;
                imag[n] = 0;
            }
            fft(real, imag);
            for (let bin = 0; bin <= FRAME_SIZE / 2; bin++) {
                const power = real[bin]! * real[bin]! + imag[bin]! * imag[bin]!;
                weighted += ((bin * capture.sampleRate) / FRAME_SIZE) * power;
                total += power;
            }
        }
    }
    return total > 0 ? weighted / total : 0;
}

/** A window's value in the metric's own unit: dBFS, or log2 of the centroid in Hz. */
function windowValue(capture: Capture, window: Seconds, metric: AutomationMetric): Measured<{ value: number }> {
    const samples = samplesOf(capture, window);
    if (!samples.ok) {
        return samples;
    }
    const power = meanPower(capture.channels, samples);
    if (!(power > 0)) {
        return { ok: false, reason: 'is digitally silent, so the change is undefined' };
    }
    if (metric === 'levelDb') {
        return { ok: true, value: 10 * Math.log10(power) };
    }
    const centroid = centroidHz(capture, samples);
    if (!(centroid > 0)) {
        return { ok: false, reason: 'has no spectral content above DC, so the centroid is undefined' };
    }
    return { ok: true, value: Math.log2(centroid) };
}

function compareWindows(
    capture: Capture,
    before: Seconds,
    after: Seconds,
    metric: AutomationMetric
): Measured<{ before: number; after: number; change: number }> {
    const first = windowValue(capture, before, metric);
    if (!first.ok) {
        return { ok: false, reason: `the before window ${first.reason}` };
    }
    const second = windowValue(capture, after, metric);
    if (!second.ok) {
        return { ok: false, reason: `the after window ${second.reason}` };
    }
    const display = (value: number) => (metric === 'levelDb' ? value : 2 ** value);
    return {
        ok: true,
        before: display(first.value),
        after: display(second.value),
        change: second.value - first.value,
    };
}

type Point = { seconds: number; value: number };

/** The metric over short frames of a region; a digitally silent frame has no centroid and is left out. */
function frameSeries(capture: Capture, region: Samples, metric: AutomationMetric): Point[] {
    const size = metric === 'levelDb' ? Math.round(LEVEL_FRAME_SECONDS * capture.sampleRate) : FRAME_SIZE;
    const hop = metric === 'levelDb' ? size : CENTROID_HOP;
    const points: Point[] = [];
    for (let start = region.start; start + size <= region.end; start += hop) {
        const frame = { start, end: start + size };
        const seconds = (start + size / 2) / capture.sampleRate;
        if (metric === 'levelDb') {
            const db = 10 * Math.log10(meanPower(capture.channels, frame));
            points.push({ seconds, value: Math.max(STEP_LEVEL_FLOOR_DB, db) });
            continue;
        }
        const centroid = centroidHz(capture, frame);
        if (centroid > 0) {
            points.push({ seconds, value: Math.log2(centroid) });
        }
    }
    return points;
}

function squaredError(values: readonly number[]): number {
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    return values.reduce((sum, value) => sum + (value - mean) ** 2, 0);
}

/**
 * The split with the smallest two-level error. Its time is midway between the centres of the frames
 * either side, which for overlapping frames keeps the estimate unbiased.
 */
function bestSplit(points: readonly Point[]): { seconds: number; error: number } {
    const values = points.map((point) => point.value);
    let best = { seconds: 0, error: Number.POSITIVE_INFINITY };
    for (let split = 1; split < values.length; split++) {
        const error = squaredError(values.slice(0, split)) + squaredError(values.slice(split));
        if (error < best.error) {
            best = { seconds: (points[split - 1]!.seconds + points[split]!.seconds) / 2, error };
        }
    }
    return best;
}

/** Summed squared error of the least-squares straight line through the points. */
function lineError(points: readonly Point[]): number {
    const meanSeconds = points.reduce((sum, point) => sum + point.seconds, 0) / points.length;
    const meanValue = points.reduce((sum, point) => sum + point.value, 0) / points.length;
    let covariance = 0;
    let variance = 0;
    for (const point of points) {
        covariance += (point.seconds - meanSeconds) * (point.value - meanValue);
        variance += (point.seconds - meanSeconds) ** 2;
    }
    const slope = covariance / variance;
    return points.reduce(
        (sum, point) => sum + (point.value - meanValue - slope * (point.seconds - meanSeconds)) ** 2,
        0
    );
}

type StepExpectation = Extract<ScenarioExpectation, { kind: 'step' }>;

function measureStep(capture: Capture, expectation: StepExpectation, region: Seconds): AutomationResult {
    const samples = samplesOf(capture, region);
    if (!samples.ok) {
        return { kind: 'unavailable', reason: `the step region ${samples.reason}` };
    }
    const predictedSeconds = (region.from + region.to) / 2;
    const guard = expectation.maxOffsetMs / 1000;
    const sides = compareWindows(
        capture,
        { from: region.from, to: predictedSeconds - guard },
        { from: predictedSeconds + guard, to: region.to },
        expectation.metric
    );
    if (!sides.ok) {
        return { kind: 'unavailable', reason: sides.reason };
    }
    const points = frameSeries(capture, samples, expectation.metric);
    if (points.length < MIN_SERIES_FRAMES) {
        return { kind: 'unavailable', reason: `the step region holds only ${points.length} sounding frame(s)` };
    }
    const split = bestSplit(points);
    return {
        kind: 'step',
        splitSeconds: split.seconds,
        predictedSeconds,
        change: sides.change,
        stepError: split.error,
        lineError: lineError(points),
    };
}

type AutomationExpectation = Extract<ScenarioExpectation, { kind: 'change' | 'step' }>;

function measureOne(
    capture: Capture,
    scenario: Scenario,
    expectation: AutomationExpectation,
    playStartSeconds: number | undefined
): AutomationResult {
    const timeline = captureTimeline(scenario.steps, expectation.capture);
    const seconds = (range: readonly [number, number]) =>
        beatRangeSeconds(range, expectation.bpm, timeline, playStartSeconds);
    if (expectation.kind === 'step') {
        const { atBeat, windowBeats } = expectation;
        const region = seconds([atBeat - windowBeats, atBeat + windowBeats]);
        return region.ok ? measureStep(capture, expectation, region) : { kind: 'unavailable', reason: region.reason };
    }
    const before = seconds(expectation.before);
    const after = seconds(expectation.after);
    if (!before.ok) {
        return { kind: 'unavailable', reason: before.reason };
    }
    if (!after.ok) {
        return { kind: 'unavailable', reason: after.reason };
    }
    const compared = compareWindows(capture, before, after, expectation.metric);
    if (!compared.ok) {
        return { kind: 'unavailable', reason: compared.reason };
    }
    const { before: first, after: second, change } = compared;
    return { kind: 'change', before: first, after: second, change, afterSeconds: after.from };
}

/** Results per `change` and `step` expectation id on one capture. */
export function measureAutomation(
    capture: Capture,
    scenario: Scenario,
    captureId: string,
    playStartSeconds: number | undefined
): Record<string, AutomationResult> {
    const results: Record<string, AutomationResult> = {};
    for (const expectation of scenario.expectations) {
        if (expectation.capture === captureId && (expectation.kind === 'change' || expectation.kind === 'step')) {
            results[expectation.id] = measureOne(capture, scenario, expectation, playStartSeconds);
        }
    }
    return results;
}
