/**
 * The measurements behind `change` and `step` expectations. Power is summed over all channels, so
 * content that lives only in the side signal counts. Level is taken about a mean, so a constant offset
 * does not count as sound: each measured window uses its own, so nothing carries from one window into
 * the next, and the level frames of a step series share their whole region's.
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
/** Mean power of -100 dBFS: a window below it is silent. */
const SILENT_POWER = 1e-10;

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
          /** The change between the first half of the before side and the second half of the after side. */
          outerChange: number;
          /** The change between the second half of the before side and the first half of the after side. */
          innerChange: number;
          /** Summed squared error of the best two-level fit and of a straight line, in dB squared. */
          stepError: number;
          lineError: number;
          /** RMS distance of the series from the two levels, in dB. */
          spread: number;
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

/** Each channel's mean over the range. */
function channelMeans(channels: Channels, { start, end }: Samples): number[] {
    return channels.map((channel) => {
        let sum = 0;
        for (const value of channel.subarray(start, end)) {
            sum += value;
        }
        return sum / (end - start);
    });
}

/** The range's mean square about `means`, one per channel, summed over the channels. */
function powerAbout(means: readonly number[], channels: Channels, { start, end }: Samples): number {
    let total = 0;
    for (const [index, channel] of channels.entries()) {
        const mean = means[index]!;
        for (const value of channel.subarray(start, end)) {
            total += (value - mean) ** 2;
        }
    }
    return total / (end - start);
}

/** The frames of a range on the hop grid, plus one ending at its end if the grid stops short of it. */
function frameStarts({ start, end }: Samples): number[] {
    const starts: number[] = [];
    for (let from = start; from + FRAME_SIZE <= end; from += CENTROID_HOP) {
        starts.push(from);
    }
    const last = starts.at(-1);
    if (last !== undefined && last + FRAME_SIZE < end) {
        starts.push(end - FRAME_SIZE);
    }
    return starts;
}

/**
 * Power-weighted spectral centroid over the Hann frames of the range, 0 when there is none. A centroid
 * below about 100 Hz is unreliable at any sample rate, more so above 48 kHz, where the bins are wider.
 */
function spectralCentroidHz(capture: Capture, range: Samples): number {
    const window = hannWindow();
    const real = new Float64Array(FRAME_SIZE);
    const imag = new Float64Array(FRAME_SIZE);
    let weighted = 0;
    let total = 0;
    for (const from of frameStarts(range)) {
        for (const channel of capture.channels) {
            for (let n = 0; n < FRAME_SIZE; n++) {
                real[n] = channel[from + n]! * window[n]!;
                imag[n] = 0;
            }
            fft(real, imag);
            // A constant offset lands in bins 0 and 1 through the Hann window, so both are left out.
            for (let bin = 2; bin <= FRAME_SIZE / 2; bin++) {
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
    const power = powerAbout(channelMeans(capture.channels, samples), capture.channels, samples);
    if (!(power >= SILENT_POWER)) {
        return { ok: false, reason: 'is silent (mean power below -100 dBFS), so the change is undefined' };
    }
    if (metric === 'levelDb') {
        return { ok: true, value: 10 * Math.log10(power) };
    }
    const centroid = spectralCentroidHz(capture, samples);
    if (!(centroid > 0)) {
        return { ok: false, reason: 'has no spectral content above DC, so the centroid is undefined' };
    }
    return { ok: true, value: Math.log2(centroid) };
}

type Named = { name: string; window: Seconds };

function compareWindows(
    capture: Capture,
    before: Named,
    after: Named,
    metric: AutomationMetric
): Measured<{ before: number; after: number; change: number }> {
    const first = windowValue(capture, before.window, metric);
    if (!first.ok) {
        return { ok: false, reason: `${before.name} ${first.reason}` };
    }
    const second = windowValue(capture, after.window, metric);
    if (!second.ok) {
        return { ok: false, reason: `${after.name} ${second.reason}` };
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

function middleSeconds(capture: Capture, { start, end }: Samples): number {
    return (start + end) / 2 / capture.sampleRate;
}

function levelSeries(capture: Capture, region: Samples): Point[] {
    const size = Math.round(LEVEL_FRAME_SECONDS * capture.sampleRate);
    // A frame holds only part of a low tone's cycle, so its own mean would be mostly signal.
    const means = channelMeans(capture.channels, region);
    const points: Point[] = [];
    for (let start = region.start; start + size <= region.end; start += size) {
        const frame = { start, end: start + size };
        const db = 10 * Math.log10(powerAbout(means, capture.channels, frame));
        points.push({ seconds: middleSeconds(capture, frame), value: Math.max(STEP_LEVEL_FLOOR_DB, db) });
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

function firstHalf({ from, to }: Seconds): Seconds {
    return { from, to: (from + to) / 2 };
}

function secondHalf({ from, to }: Seconds): Seconds {
    return { from: (from + to) / 2, to };
}

/** The change from one half of the before side to one half of the after side. */
function compareHalves(
    capture: Capture,
    pair: 'outer' | 'inner',
    before: Seconds,
    after: Seconds,
    metric: AutomationMetric
) {
    return compareWindows(
        capture,
        { name: `the ${pair} half of the before side`, window: before },
        { name: `the ${pair} half of the after side`, window: after },
        metric
    );
}

function measureStep(capture: Capture, expectation: StepExpectation, region: Seconds): AutomationResult {
    const samples = samplesOf(capture, region);
    if (!samples.ok) {
        return { kind: 'unavailable', reason: `the step region ${samples.reason}` };
    }
    const predictedSeconds = (region.from + region.to) / 2;
    const guard = expectation.maxOffsetMs / 1000;
    const before = { from: region.from, to: predictedSeconds - guard };
    const after = { from: predictedSeconds + guard, to: region.to };
    const sides = compareWindows(
        capture,
        { name: 'the before window', window: before },
        { name: 'the after window', window: after },
        expectation.metric
    );
    if (!sides.ok) {
        return { kind: 'unavailable', reason: sides.reason };
    }
    const { metric } = expectation;
    const outer = compareHalves(capture, 'outer', firstHalf(before), secondHalf(after), metric);
    if (!outer.ok) {
        return { kind: 'unavailable', reason: outer.reason };
    }
    const inner = compareHalves(capture, 'inner', secondHalf(before), firstHalf(after), metric);
    if (!inner.ok) {
        return { kind: 'unavailable', reason: inner.reason };
    }
    const points = levelSeries(capture, samples);
    const split = bestSplit(points);
    return {
        kind: 'step',
        splitSeconds: split.seconds,
        predictedSeconds,
        change: sides.change,
        outerChange: outer.change,
        innerChange: inner.change,
        stepError: split.error,
        lineError: lineError(points),
        spread: Math.sqrt(split.error / points.length),
    };
}

type AutomationExpectation = Extract<ScenarioExpectation, { kind: 'change' | 'step' }>;

function measureOne(capture: Capture, scenario: Scenario, expectation: AutomationExpectation): AutomationResult {
    const timeline = captureTimeline(scenario.steps, expectation.capture);
    const seconds = (range: readonly [number, number]) => beatRangeSeconds(range, scenario.fixture.template, timeline);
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
    const compared = compareWindows(
        capture,
        { name: 'the before window', window: before },
        { name: 'the after window', window: after },
        expectation.metric
    );
    if (!compared.ok) {
        return { kind: 'unavailable', reason: compared.reason };
    }
    const { before: first, after: second, change } = compared;
    return { kind: 'change', before: first, after: second, change, afterSeconds: after.from };
}

/** Results per `change` and `step` expectation id on one capture. The capture's samples are not modified. */
export function measureAutomation(
    capture: Capture,
    scenario: Scenario,
    captureId: string
): Record<string, AutomationResult> {
    const expectations = scenario.expectations.filter(
        (expectation): expectation is AutomationExpectation =>
            expectation.capture === captureId && (expectation.kind === 'change' || expectation.kind === 'step')
    );
    if (expectations.length === 0) {
        return {};
    }
    const results: Record<string, AutomationResult> = {};
    for (const expectation of expectations) {
        results[expectation.id] = measureOne(capture, scenario, expectation);
    }
    return results;
}
