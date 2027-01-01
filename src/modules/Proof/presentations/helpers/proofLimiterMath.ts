import { type DitherMode } from '../../models/ProofPatch';

export const LIMITER_SAMPLE_RATE = 48_000;
export const LIMITER_MAIN_WIDTH = 858;
export const LIMITER_MAIN_HEIGHT = 336;
export const LIMITER_MAIN_HEIGHT_ALERT = 308;
export const LIMITER_DITHER_WIDTH = 878;
export const LIMITER_DITHER_HEIGHT = 140;
export const LIMITER_PASSAGE_TOOLTIP = 'Fixed 468 ms test passage, not live audio';
export const DITHER_BITS_OFF_TOOLTIP = 'Bits has no effect while Dither is Off';

const LIMITER_PASSAGE_MS = 480;
const LIMITER_SHOW_MS = 468;
const LIMITER_PLOT_LEFT = 44;
const LIMITER_PLOT_RIGHT = LIMITER_MAIN_WIDTH - 14;
const LIMITER_HEADER_TOP = 26;
const LIMITER_PEAK_SCALE = 1.56;
const LIMITER_GAIN_AVERAGE_MS = 250;
const LIMITER_TRANSIENT_DEADBAND = 0.05;
const DITHER_TONE_SAMPLES = 480;
const DITHER_TONE_HZ = 240;
const DITHER_TONE_DB = -84;
const DITHER_PLOT_RIGHT = LIMITER_DITHER_WIDTH - 14;

/**
 * 4-phase, 12-tap polyphase filter bank from ITU-R BS.1770-4 Table 3, matching
 * `crates/daw-dsp/src/proof/true_peak.rs`.
 */
const PHASE_0: readonly number[] = [
    0.001_708_984_375, 0.010_986_328_125, -0.019_653_320_312_5, 0.033_203_125, -0.059_448_242_187_5,
    0.137_329_101_562_5, 0.972_167_968_75, -0.102_294_921_875, 0.047_607_421_875, -0.026_611_328_125, 0.014_892_578_125,
    -0.008_300_781_25,
];

const PHASE_1: readonly number[] = [
    -0.029_174_804_687_5, 0.029_296_875, -0.051_757_812_5, 0.089_111_328_125, -0.166_503_906_25, 0.465_087_890_625,
    0.779_785_156_25, -0.200_317_382_812_5, 0.101_562_5, -0.058_227_539_062_5, 0.033_081_054_687_5,
    -0.018_920_898_437_5,
];

export const BS1770_PHASE_COEFFS: readonly (readonly number[])[] = [
    PHASE_0,
    PHASE_1,
    [...PHASE_1].reverse(),
    [...PHASE_0].reverse(),
];

const POWR1_COEFFS = [2.033, -2.165, 1.959, -1.59, 0.869, -0.382] as const;

const PASSAGE_HITS: readonly (readonly [number, number, number])[] = [
    [40, 1.2, 0],
    [165, 0.5, 1],
    [230, 0.92, 2],
    [262, 0.42, 1],
    [345, 1.12, 0],
    [452, 0.45, 1],
];

export type LimiterTickLabel = { value: number; y: number; label: string };
export type TimeTickLabel = { x: number; label: string };

export type LimiterPlotData = {
    height: number;
    waveHeight: number;
    gainTop: number;
    gainMaxDb: 6 | 12 | 24;
    centerY: number;
    ceilingY: number;
    negCeilingY: number;
    beforeArea: string;
    afterArea: string;
    wavePath: string;
    reductionPath: string;
    reductionAreaPath: string;
    dropX: number;
    meetX: number;
    hasDrop: boolean;
    gridPath: string;
    gainTicks: readonly LimiterTickLabel[];
    timeTicks: readonly TimeTickLabel[];
};

export type DitherPlotData = {
    steppedPath: string;
    sourcePath: string;
    gridPath: string;
    axisY: number;
    lsbLabel: string | null;
    lsbLabelY: number;
    timeTicks: readonly TimeTickLabel[];
};

function clamp01(value: number): number {
    return Math.min(1, Math.max(0, value));
}

function dbToLinear(db: number): number {
    return 10 ** (db / 20);
}

function linearToDb(value: number): number {
    return 20 * Math.log10(Math.max(1e-12, value));
}

function formatMinus(value: number | string): string {
    return String(value).replaceAll('-', '−');
}

function roundHalfAwayFromZero(value: number): number {
    if (value === 0) {
        return 0;
    }
    if (value < 0) {
        return -Math.round(-value);
    }
    return Math.round(value);
}

function buildPolyline(points: ReadonlyArray<readonly [number, number]>): string {
    if (points.length === 0) {
        return '';
    }
    const parts: string[] = [];
    for (const [x, y] of points) {
        parts.push(`${x.toFixed(2)} ${y.toFixed(2)}`);
    }
    return `M${parts.join('L')}`;
}

function buildWaveEnvelopeArea(input: {
    samples: Float64Array;
    cols: number;
    samplesPerCol: number;
    yFromVal: (val: number) => number;
}): string {
    const { samples, cols, samplesPerCol, yFromVal } = input;
    const upper: Array<readonly [number, number]> = [];
    const lower: Array<readonly [number, number]> = [];
    const maxIndex = samples.length - 1;

    for (let col = 0; col < cols; col += 1) {
        const start = Math.floor(col * samplesPerCol);
        const end = Math.min(maxIndex, Math.floor((col + 1) * samplesPerCol));
        let lo = 9;
        let hi = -9;
        for (let idx = start; idx <= end; idx += 1) {
            const sample = samples[idx] ?? 0;
            if (sample < lo) {
                lo = sample;
            }
            if (sample > hi) {
                hi = sample;
            }
        }
        const x = LIMITER_PLOT_LEFT + col + 0.5;
        upper.push([x, yFromVal(Math.max(hi, 0))]);
        lower.push([x, yFromVal(Math.min(lo, 0))]);
    }

    const lowerReversed = [...lower].reverse();
    return `${buildPolyline(upper)}${buildPolyline(lowerReversed).replace('M', 'L')}Z`;
}

/**
 * Reconstruct 4x inter-sample true peaks across a buffer using BS.1770-4 Table 3,
 * taking `max(|x[i]|, max_phase |sum_k h[phase][k] * x[i - k]|)` as in `limiter.rs`.
 */
export function detectTruePeaks(input: Float64Array): Float64Array {
    const peaks = new Float64Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
        let peak = Math.abs(input[i] ?? 0);
        for (const phase of BS1770_PHASE_COEFFS) {
            let acc = 0;
            const limit = Math.min(12, i + 1);
            for (let k = 0; k < limit; k += 1) {
                acc += (phase[k] ?? 0) * (input[i - k] ?? 0);
            }
            const mag = Math.abs(acc);
            if (mag > peak) {
                peak = mag;
            }
        }
        peaks[i] = peak;
    }
    return peaks;
}

function hitContribution(u: number, amplitude: number, kind: number, hp: number): number {
    if (kind === 0) {
        const phase = (52 * u) / 1000 + 1.7 * (1 - Math.exp(-u / 14));
        return amplitude * Math.exp(-u / 55) * Math.sin(2 * Math.PI * phase);
    }
    if (kind === 1) {
        return amplitude * Math.exp(-u / 12) * hp;
    }
    const tone = 0.5 * Math.exp(-u / 40) * Math.sin(2 * Math.PI * 0.19 * u);
    return amplitude * (Math.exp(-u / 26) * hp * 0.8 + tone);
}

/** Deterministic 480 ms test passage at 48 kHz used to illustrate limiter behavior. */
export function buildLimiterTestPassage(): Float64Array {
    const count = Math.round(LIMITER_PASSAGE_MS * 48);
    const out = new Float64Array(count);
    let seed = 77;
    let hp = 0;
    let last = 0;

    for (let i = 0; i < count; i += 1) {
        const t = i / 48;
        let sample =
            0.34 * Math.sin((2 * Math.PI * 55 * t) / 1000) +
            0.16 * Math.sin((2 * Math.PI * 220 * t) / 1000 + 1) +
            0.1 * Math.sin((2 * Math.PI * 331 * t) / 1000);
        seed = (seed * 16807) % 2147483647;
        const rnd = seed / 1073741824 - 1;
        hp = 0.82 * (hp + rnd - last);
        last = rnd;

        for (const [at, amp, kind] of PASSAGE_HITS) {
            const u = t - at;
            if (u >= 0) {
                sample += hitContribution(u, amp, kind, hp);
            }
        }
        out[i] = sample;
    }

    return out;
}

function releaseCoeff(ms: number, sampleRate: number): number {
    return Math.exp(-1 / (ms * 0.001 * sampleRate));
}

function pushMonotonicPeak(input: {
    deque: number[];
    head: number;
    peaks: Float64Array;
    index: number;
    windowStart: number;
}): number {
    const { deque, peaks, index, windowStart } = input;
    let nextHead = input.head;
    const currentPeak = peaks[index] ?? 0;

    while (deque.length > nextHead) {
        const backIndex = deque[deque.length - 1] ?? 0;
        if ((peaks[backIndex] ?? 0) > currentPeak) {
            break;
        }
        deque.pop();
    }
    deque.push(index);

    while (deque.length > nextHead && (deque[nextHead] ?? 0) < windowStart) {
        nextHead += 1;
    }
    if (nextHead > 1024) {
        deque.splice(0, nextHead);
        nextHead = 0;
    }
    return nextHead;
}

function computeNextLimiterGain(input: {
    windowMax: number;
    ceiling: number;
    gain: number;
    gainAvg: number;
    rs: number;
    rf: number;
}): number {
    const { windowMax, ceiling, gain, gainAvg, rs, rf } = input;
    let requiredGain = 1;
    if (windowMax > ceiling) {
        requiredGain = ceiling / windowMax;
    }
    if (requiredGain < gain) {
        return requiredGain;
    }
    let gap = 0;
    if (gainAvg > 1e-6) {
        gap = clamp01((gainAvg - gain) / gainAvg);
    }
    const transient = Math.sqrt(clamp01((gap - LIMITER_TRANSIENT_DEADBAND) / (1 - LIMITER_TRANSIENT_DEADBAND)));
    const release = rs + (rf - rs) * transient;
    return release * gain + (1 - release) * requiredGain;
}

/**
 * Simulate the Proof look-ahead brickwall limiter (`crates/daw-dsp/src/proof/limiter.rs`):
 * 4x true-peak detection, O(N) monotonic deque peak window, instant attack,
 * two-speed program-dependent release, and look-ahead aligned output & gain.
 */
export function simulateLimiter(
    input: Float64Array,
    params: { ceilingDb: number; lookaheadMs: number; releaseMs: number; sampleRate?: number }
): { output: Float64Array; gain: Float64Array } {
    const sampleRate = params.sampleRate ?? LIMITER_SAMPLE_RATE;
    const lookaheadSamples = Math.floor(params.lookaheadMs * 0.001 * sampleRate);
    const ceiling = dbToLinear(params.ceilingDb);
    const rs = releaseCoeff(params.releaseMs, sampleRate);
    const rf = releaseCoeff(Math.max(5, params.releaseMs * 0.12), sampleRate);
    const av = releaseCoeff(LIMITER_GAIN_AVERAGE_MS, sampleRate);

    const peaks = detectTruePeaks(input);
    const output = new Float64Array(input.length);
    const gainOut = new Float64Array(input.length);
    const deque: number[] = [];
    let head = 0;
    let gain = 1;
    let gainAvg = 1;

    for (let i = 0; i < input.length; i += 1) {
        head = pushMonotonicPeak({ deque, head, peaks, index: i, windowStart: i - lookaheadSamples });
        const windowMax = peaks[deque[head] ?? i] ?? 0;
        gain = computeNextLimiterGain({ windowMax, ceiling, gain, gainAvg, rs, rf });
        gainAvg = av * gainAvg + (1 - av) * gain;

        if (i >= lookaheadSamples) {
            const outIdx = i - lookaheadSamples;
            gainOut[outIdx] = gain;
            output[outIdx] = (input[outIdx] ?? 0) * gain;
        }
    }

    return { output, gain: gainOut };
}

/** 10 ms of a 240 Hz sine tone at -84 dBFS (48 kHz) used for the dither plot. */
export function buildDitherTestTone(): Float64Array {
    const amp = dbToLinear(DITHER_TONE_DB);
    const tone = new Float64Array(DITHER_TONE_SAMPLES);
    for (let i = 0; i < DITHER_TONE_SAMPLES; i += 1) {
        tone[i] = amp * Math.sin((2 * Math.PI * DITHER_TONE_HZ * i) / LIMITER_SAMPLE_RATE);
    }
    return tone;
}

function runNoiseShapedDither(
    input: Float64Array,
    lsb: number,
    quantizeTpdf: (sample: number) => number
): Float64Array {
    const output = new Float64Array(input.length);
    const errorHistory = [0, 0, 0, 0, 0, 0];
    let historyPos = 0;

    for (let i = 0; i < input.length; i += 1) {
        let shapedError = 0;
        for (let k = 0; k < POWR1_COEFFS.length; k += 1) {
            shapedError += (POWR1_COEFFS[k] ?? 0) * (errorHistory[(historyPos + 6 - k) % 6] ?? 0);
        }
        const dithered = quantizeTpdf((input[i] ?? 0) - shapedError);
        const quantized = roundHalfAwayFromZero(dithered / lsb) * lsb;
        historyPos = (historyPos + 1) % 6;
        errorHistory[historyPos] = quantized - dithered;
        output[i] = quantized;
    }

    return output;
}

/**
 * Apply Proof's TPDF or POW-R #1 noise-shaped dither (`crates/daw-dsp/src/proof/dither.rs`).
 */
export function simulateDither(input: Float64Array, params: { mode: DitherMode; bits: number }): Float64Array {
    if (params.mode === 'off') {
        return new Float64Array(input);
    }

    const clampedBits = Math.max(8, Math.min(32, Math.round(params.bits)));
    const lsb = 2 ** -(clampedBits - 1);
    let rngState = 0xdeadbeef >>> 0;
    const nextRandom = (): number => {
        rngState ^= (rngState << 13) >>> 0;
        rngState >>>= 0;
        rngState ^= rngState >>> 17;
        rngState ^= (rngState << 5) >>> 0;
        rngState >>>= 0;
        return rngState / 4_294_967_295 - 0.5;
    };
    const quantizeTpdf = (sample: number): number => {
        const dithered = sample + (nextRandom() + nextRandom()) * lsb;
        return roundHalfAwayFromZero(dithered / lsb) * lsb;
    };

    if (params.mode === 'tpdf') {
        const output = new Float64Array(input.length);
        for (let i = 0; i < input.length; i += 1) {
            output[i] = quantizeTpdf(input[i] ?? 0);
        }
        return output;
    }

    return runNoiseShapedDither(input, lsb, quantizeTpdf);
}

function resolveReductionScale(gain: Float64Array, showSamples: number): 6 | 12 | 24 {
    let minGain = 1;
    const end = Math.min(gain.length, showSamples);
    for (let i = 0; i < end; i += 1) {
        const g = gain[i] ?? 1;
        if (g > 0 && g < minGain) {
            minGain = g;
        }
    }
    const deepDb = -linearToDb(minGain);
    if (deepDb <= 6) {
        return 6;
    }
    if (deepDb <= 12) {
        return 12;
    }
    return 24;
}

function buildGainReductionPath(input: {
    gain: Float64Array;
    cols: number;
    samplesPerCol: number;
    yFromDb: (db: number) => number;
}): string {
    const { gain, cols, samplesPerCol, yFromDb } = input;
    const points: Array<readonly [number, number]> = [];
    const maxIndex = gain.length - 1;

    for (let col = 0; col < cols; col += 1) {
        const start = Math.floor(col * samplesPerCol);
        const end = Math.min(maxIndex, Math.floor((col + 1) * samplesPerCol));
        let minGain = 1;
        for (let idx = start; idx <= end; idx += 1) {
            const g = gain[idx] ?? 1;
            if (g > 0 && g < minGain) {
                minGain = g;
            }
        }
        points.push([LIMITER_PLOT_LEFT + col + 0.5, yFromDb(linearToDb(minGain))]);
    }

    return buildPolyline(points);
}

/** Build SVG path data and tick coordinates for the Limiter waveform & reduction screen. */
export function buildLimiterPlotData(params: {
    ceilingDb: number;
    lookaheadMs: number;
    releaseMs: number;
    height: number;
}): LimiterPlotData {
    const { ceilingDb, lookaheadMs, releaseMs, height } = params;
    const waveHeight = Math.round((height - 26) * 0.7);
    const gainHeight = height - 26 - waveHeight;
    const centerY = LIMITER_HEADER_TOP + (waveHeight - LIMITER_HEADER_TOP) / 2;
    const yFromVal = (val: number): number => centerY - (val / LIMITER_PEAK_SCALE) * (centerY - LIMITER_HEADER_TOP);
    const xFromMs = (ms: number): number =>
        LIMITER_PLOT_LEFT + ((LIMITER_PLOT_RIGHT - LIMITER_PLOT_LEFT) * ms) / LIMITER_SHOW_MS;

    const input = buildLimiterTestPassage();
    const { output, gain } = simulateLimiter(input, { ceilingDb, lookaheadMs, releaseMs });
    const cols = LIMITER_PLOT_RIGHT - LIMITER_PLOT_LEFT;
    const samplesPerCol = (LIMITER_SHOW_MS * 48) / cols;

    const beforeArea = buildWaveEnvelopeArea({ samples: input, cols, samplesPerCol, yFromVal });
    const afterArea = buildWaveEnvelopeArea({ samples: output, cols, samplesPerCol, yFromVal });

    const waveSamples = Math.floor(LIMITER_SHOW_MS * 6);
    const wavePoints: Array<readonly [number, number]> = [];
    for (let i = 0; i < waveSamples; i += 1) {
        wavePoints.push([xFromMs(i / 6), yFromVal(output[i * 8] ?? 0)]);
    }

    const gainTop = waveHeight + 8;
    const gainMaxDb = resolveReductionScale(gain, LIMITER_SHOW_MS * 48);
    const yFromGainDb = (db: number): number => gainTop + (-db * (gainHeight - 10)) / gainMaxDb;
    const reductionPath = buildGainReductionPath({ gain, cols, samplesPerCol, yFromDb: yFromGainDb });
    const reductionAreaPath = `${reductionPath}L${LIMITER_PLOT_RIGHT} ${gainTop}H${LIMITER_PLOT_LEFT}Z`;

    const showSampleCount = LIMITER_SHOW_MS * 48;
    let firstIdx = 0;
    while (firstIdx < showSampleCount && (gain[firstIdx] ?? 1) > 0.9999) {
        firstIdx += 1;
    }
    const hasDrop = firstIdx < showSampleCount;
    const dropMs = firstIdx / 48;
    const dropX = xFromMs(dropMs);
    const meetX = xFromMs(dropMs + lookaheadMs);

    const ceilLin = dbToLinear(ceilingDb);
    const ceilingY = Math.round(yFromVal(ceilLin)) + 0.5;
    const negCeilingY = Math.round(yFromVal(-ceilLin)) + 0.5;

    const timeMarks = [100, 200, 300, 400];
    const timeGrid = timeMarks.map((t) => `M${xFromMs(t).toFixed(1)} 0V${height - 26}`).join('');
    const midGainY = yFromGainDb(-gainMaxDb / 2);
    const fullGainY = yFromGainDb(-gainMaxDb);
    const gainGrid = [
        `M${LIMITER_PLOT_LEFT} ${midGainY}H${LIMITER_PLOT_RIGHT}`,
        `M${LIMITER_PLOT_LEFT} ${fullGainY}H${LIMITER_PLOT_RIGHT}`,
    ].join('');

    return {
        height,
        waveHeight,
        gainTop,
        gainMaxDb,
        centerY,
        ceilingY,
        negCeilingY,
        beforeArea,
        afterArea,
        wavePath: buildPolyline(wavePoints),
        reductionPath,
        reductionAreaPath,
        dropX,
        meetX,
        hasDrop,
        gridPath: `${timeGrid}${gainGrid}`,
        gainTicks: [0, -gainMaxDb / 2, -gainMaxDb].map((value) => ({
            value,
            y: yFromGainDb(value) + (value !== 0 ? 4 : 8),
            label: formatMinus(value),
        })),
        timeTicks: timeMarks.map((t) => ({ x: xFromMs(t), label: `${t} ms` })),
    };
}

function buildDitherGridPath(input: {
    mode: DitherMode;
    bits: number;
    lsb: number;
    yFromVal: (val: number) => number;
    xFromSample: (idx: number) => number;
}): string {
    const { mode, bits, lsb, yFromVal, xFromSample } = input;
    let stepLines = '';
    if (mode !== 'off' && bits === 16) {
        for (const k of [-4, -3, -2, -1, 1, 2, 3, 4]) {
            stepLines += `M${LIMITER_PLOT_LEFT} ${Math.round(yFromVal(k * lsb)) + 0.5}H${DITHER_PLOT_RIGHT}`;
        }
    }
    const timeLines = [2, 4, 6, 8]
        .map((t) => `M${xFromSample(t * 48)} 0V${LIMITER_DITHER_HEIGHT - 24}`)
        .join('');
    return `${stepLines}${timeLines}`;
}

/** Build SVG path data and quantization labels for the Dither result screen. */
export function buildDitherPlotData(params: { mode: DitherMode; bits: number }): DitherPlotData {
    const { mode, bits } = params;
    const src = buildDitherTestTone();
    const out = simulateDither(src, { mode, bits });
    const lsb = 2 ** -(bits - 1);
    const axisY = (LIMITER_DITHER_HEIGHT - 24) / 2;
    const maxAmp = 4.6 * 2 ** -15;
    const yFromVal = (val: number): number => axisY - (val / maxAmp) * (axisY - 2);
    const xFromSample = (idx: number): number =>
        LIMITER_PLOT_LEFT + ((DITHER_PLOT_RIGHT - LIMITER_PLOT_LEFT) * idx) / DITHER_TONE_SAMPLES;

    let steppedPath = '';
    const sourcePoints: Array<readonly [number, number]> = [];
    for (let i = 0; i < out.length; i += 1) {
        const yStr = yFromVal(out[i] ?? 0).toFixed(1);
        let prefix = `V${yStr}`;
        if (i === 0) {
            prefix = `M${xFromSample(0)} ${yStr}`;
        }
        steppedPath += `${prefix}H${xFromSample(i + 1).toFixed(1)}`;
        sourcePoints.push([xFromSample(i), yFromVal(src[i] ?? 0)]);
    }

    let lsbLabel: string | null = null;
    let lsbLabelY = 0;
    if (mode !== 'off') {
        const stepMultiplier = bits === 16 ? 1 : 256;
        const refVal = lsb * stepMultiplier;
        lsbLabel = formatMinus(Math.round(linearToDb(refVal)));
        lsbLabelY = yFromVal(refVal) + 4;
    }

    return {
        steppedPath,
        sourcePath: buildPolyline(sourcePoints),
        gridPath: buildDitherGridPath({ mode, bits, lsb, yFromVal, xFromSample }),
        axisY,
        lsbLabel,
        lsbLabelY,
        timeTicks: [2, 4, 6, 8].map((t) => ({ x: xFromSample(t * 48), label: `${t} ms` })),
    };
}
