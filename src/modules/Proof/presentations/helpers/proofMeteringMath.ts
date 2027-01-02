import { TARGET_LABELS, type ProofTarget } from '../../models/ProofPatch';

import {
    PROOF_LOUDNESS_CAPACITY,
    formatLoudnessValue,
    formatTargetLufsValue,
    hasIntegratedReading,
} from './proofChainLoudnessMath';
import { formatSignedDb } from './proofChainStageMath';

export const METERING_MAIN_WIDTH = 880;
export const METERING_LOUDNESS_HEIGHT = 256;
export const METERING_LOUDNESS_HEIGHT_ALERT = 228;
export const METERING_TONAL_HEIGHT = 220;
export const METERING_SIDE_WIDTH = 250;
export const METERING_GAIN_HEIGHT = 116;
export const METERING_GAIN_HEIGHT_ALERT = 88;
export const METERING_CORR_HEIGHT = 126;
export const METERING_RANGE_TOOLTIP =
    '10th to 95th percentile of the last 30 seconds; Range in the strip is since the last reset';

export const METERING_LOUDNESS_TICKS = [-6, -12, -18, -24, -30] as const;
export const METERING_LOUDNESS_TIME_MARKS = [5, 10, 15, 20, 25] as const;
export const METERING_TONAL_DB_TICKS = [-10, -20, -30, -40] as const;
export const METERING_TONAL_GRID_FREQS = [50, 100, 200, 500, 1000, 2000, 5000, 10_000] as const;
export const METERING_CORR_LABELS = [
    ['−1', -1],
    ['−0.5', -0.5],
    ['0', 0],
    ['+0.5', 0.5],
    ['+1', 1],
] as const;

const PLOT_LEFT = 40;
const LOUD_PLOT_RIGHT = METERING_MAIN_WIDTH - 128;
const LOUD_HIST_LEFT = LOUD_PLOT_RIGHT + 14;
const LOUD_HIST_WIDTH = 84;
const LOUD_HIST_BINS = 64;

const TONAL_PLOT_RIGHT = METERING_MAIN_WIDTH - 14;
const TONAL_PLOT_TOP = METERING_TONAL_HEIGHT - 24;
const TONAL_CURVE_POINTS = 160;
const TONAL_BAR_COUNT = 100;
const TONAL_DB_SPAN = 46;

type CurvePoint = { freq: number; db: number };

const HARMAN_BASE_POINTS: readonly CurvePoint[] = [
    { freq: 20, db: -28 },
    { freq: 50, db: -25 },
    { freq: 100, db: -23 },
    { freq: 200, db: -21 },
    { freq: 500, db: -20 },
    { freq: 1000, db: -20 },
    { freq: 2000, db: -19 },
    { freq: 3000, db: -18 },
    { freq: 4000, db: -19 },
    { freq: 6000, db: -22 },
    { freq: 8000, db: -23 },
    { freq: 10_000, db: -25 },
    { freq: 12_000, db: -27 },
    { freq: 16_000, db: -30 },
    { freq: 20_000, db: -35 },
];

const EDM_ADJUSTMENTS: readonly CurvePoint[] = [
    { freq: 30, db: 5 },
    { freq: 60, db: 4 },
    { freq: 80, db: 3 },
    { freq: 3000, db: 2 },
    { freq: 5000, db: 2 },
];

const HARMAN_CLUB_POINTS: readonly CurvePoint[] = HARMAN_BASE_POINTS.map((point) => {
    let db = point.db;
    for (const adj of EDM_ADJUSTMENTS) {
        const diff = Math.abs(point.freq - adj.freq);
        if (diff < point.freq * 0.3) {
            db += adj.db * (1 - diff / (point.freq * 0.3));
        }
    }
    return { freq: point.freq, db };
});

export type HistogramBar = {
    index: number;
    d: string;
    aboveTarget: boolean;
};

export type MeteringLoudnessData = {
    height: number;
    plotHeight: number;
    plotLeft: number;
    plotRight: number;
    histLeft: number;
    histRight: number;
    targetY: number;
    targetLabel: string;
    targetLabelY: number;
    momentaryLinePath: string;
    momentaryAreaPath: string;
    shortTermLinePath: string;
    histogramBars: readonly HistogramBar[];
    hasRange: boolean;
    rangeTopY: number;
    rangeBottomY: number;
    hasIntegrated: boolean;
    integratedY: number;
    tickCoords: readonly { value: number; y: number; label: string }[];
    timeCoords: readonly { x: number; label: string }[];
};

export type TonalSpectrumBar = {
    index: number;
    x: number;
    y: number;
    width: number;
    height: number;
    outsideTarget: boolean;
};

export type TonalBalanceData = {
    fftVersion: number;
    height: number;
    plotHeight: number;
    plotLeft: number;
    plotRight: number;
    targetPath: string;
    bandUpperPath: string;
    bandLowerPath: string;
    bandAreaPath: string;
    bars: readonly TonalSpectrumBar[];
    dbTicks: readonly { value: number; y: number; label: string }[];
    freqTicks: readonly { freq: number; x: number; label: string }[];
};

export type GainBarItem = {
    label: string;
    y: number;
    barEndX: number;
    valueText: string;
    color: string;
};

export type GainBarsData = {
    width: number;
    height: number;
    items: readonly GainBarItem[];
};

export type CorrelationGaugeData = {
    width: number;
    height: number;
    outerArcPath: string;
    negArcPath: string;
    posArcPath: string;
    ticksPath: string;
    needlePath: string;
    labels: readonly { text: string; x: number; y: number }[];
};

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

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

function formatTargetLabel(target: ProofTarget, targetLufs: number): string {
    const prefix = target === 'custom' ? 'Custom' : TARGET_LABELS[target];
    return `${prefix} ${formatTargetLufsValue(targetLufs)}`;
}

/** Energy-domain arithmetic mean of LUFS readings (`10 * log10(mean(10^(v/10)))`). */
export function computeEnergyMeanLufs(values: readonly number[]): number {
    if (values.length === 0) {
        return -100;
    }
    let linearSum = 0;
    for (const value of values) {
        if (Number.isFinite(value) && value > -100) {
            linearSum += 10 ** (value / 10);
        } else {
            linearSum += 10 ** (-100 / 10);
        }
    }
    const meanLinear = linearSum / values.length;
    if (meanLinear <= 0) {
        return -100;
    }
    return 10 * Math.log10(meanLinear);
}

function computeShortTermWindow(visible: readonly number[]): number[] {
    const shortTerm: number[] = [];
    for (let i = 0; i < visible.length; i += 1) {
        const start = Math.max(0, i - 29);
        shortTerm.push(computeEnergyMeanLufs(visible.slice(start, i + 1)));
    }
    return shortTerm;
}

function computePercentileRange(
    visible: readonly number[],
    shortTerm: readonly number[]
): { hasRange: boolean; lo: number; hi: number } {
    if (visible.length < 2) {
        return { hasRange: false, lo: -36, hi: -36 };
    }
    let source = visible;
    if (visible.length >= 30) {
        source = shortTerm.slice(29);
    }
    const sorted = [...source].sort((a, b) => a - b);
    const quantile = (p: number): number => sorted[Math.round((sorted.length - 1) * p)] ?? -36;
    return { hasRange: true, lo: quantile(0.1), hi: quantile(0.95) };
}

function buildHistogramBars(input: {
    visible: readonly number[];
    targetLufs: number;
    plotHeight: number;
    yFromLufs: (v: number) => number;
}): HistogramBar[] {
    const { visible, targetLufs, plotHeight, yFromLufs } = input;
    const bins = Array.from({ length: LOUD_HIST_BINS }, () => 0);
    for (const value of visible) {
        const idx = clamp(Math.floor((-value - 4) * 2), 0, LOUD_HIST_BINS - 1);
        bins[idx] = (bins[idx] ?? 0) + 1;
    }
    const maxCount = Math.max(1, ...bins);
    const barHeight = ((plotHeight - 4) / LOUD_HIST_BINS - 1).toFixed(2);
    const result: HistogramBar[] = [];

    for (let i = 0; i < bins.length; i += 1) {
        const count = bins[i] ?? 0;
        if (count === 0) {
            continue;
        }
        const width = ((LOUD_HIST_WIDTH * count) / maxCount).toFixed(1);
        const y = (yFromLufs(-4 - i / 2) + 0.5).toFixed(1);
        result.push({
            index: i,
            d: `M${LOUD_HIST_LEFT} ${y}h${width}v${barHeight}h-${width}z`,
            aboveTarget: -4 - i / 2 - 0.25 > targetLufs,
        });
    }
    return result;
}

/** Build SVG path geometry and readouts for the Metering 30 s loudness screen. */
export function buildMeteringLoudnessData(input: {
    samples: readonly number[];
    target: ProofTarget;
    targetLufs: number;
    integratedLufs: number;
    height: number;
}): MeteringLoudnessData {
    const { samples, target, targetLufs, integratedLufs, height } = input;
    const plotHeight = height - 24;
    const yFromLufs = (v: number): number => ((plotHeight - 4) * clamp(-v - 4, 0, 32)) / 32 + 4;
    const xFromSlot = (slot: number): number => PLOT_LEFT + ((LOUD_PLOT_RIGHT - PLOT_LEFT) * slot) / 299;

    let visible = samples;
    if (samples.length > PROOF_LOUDNESS_CAPACITY) {
        visible = samples.slice(-PROOF_LOUDNESS_CAPACITY);
    }
    const offset = PROOF_LOUDNESS_CAPACITY - visible.length;
    const shortTerm = computeShortTermWindow(visible);

    const mPoints: Array<readonly [number, number]> = [];
    const sPoints: Array<readonly [number, number]> = [];
    for (let i = 0; i < visible.length; i += 1) {
        const x = xFromSlot(offset + i);
        mPoints.push([x, yFromLufs(visible[i] ?? -36)]);
        sPoints.push([x, yFromLufs(shortTerm[i] ?? -36)]);
    }

    const momentaryLinePath = buildPolyline(mPoints);
    const startX = xFromSlot(offset);
    let momentaryAreaPath = '';
    if (visible.length > 0) {
        momentaryAreaPath = `${momentaryLinePath}L${LOUD_PLOT_RIGHT} ${plotHeight}H${startX.toFixed(2)}Z`;
    }
    const shortTermLinePath = buildPolyline(sPoints);

    const range = computePercentileRange(visible, shortTerm);
    const targetY = Math.round(yFromLufs(targetLufs)) + 0.5;
    let targetLabelY = targetY - 6;
    if (targetY < 28) {
        targetLabelY = targetY + 14;
    }

    return {
        height,
        plotHeight,
        plotLeft: PLOT_LEFT,
        plotRight: LOUD_PLOT_RIGHT,
        histLeft: LOUD_HIST_LEFT,
        histRight: LOUD_HIST_LEFT + LOUD_HIST_WIDTH,
        targetY,
        targetLabel: formatTargetLabel(target, targetLufs),
        targetLabelY,
        momentaryLinePath,
        momentaryAreaPath,
        shortTermLinePath,
        histogramBars: buildHistogramBars({ visible, targetLufs, plotHeight, yFromLufs }),
        hasRange: range.hasRange,
        rangeTopY: yFromLufs(range.hi),
        rangeBottomY: yFromLufs(range.lo),
        hasIntegrated: hasIntegratedReading(integratedLufs),
        integratedY: yFromLufs(integratedLufs),
        tickCoords: METERING_LOUDNESS_TICKS.map((v) => ({
            value: v,
            y: Math.round(yFromLufs(v)) + 0.5,
            label: `−${-v}`,
        })),
        timeCoords: METERING_LOUDNESS_TIME_MARKS.map((t) => ({
            x: xFromSlot(t * 10),
            label: `${30 - t} s`,
        })),
    };
}

/** Evaluate the Harman target curve (with EDM adjustment when `target === 'club'`) in dB. */
export function evaluateTonalTargetDb(freqHz: number, target: ProofTarget): number {
    const points = target === 'club' ? HARMAN_CLUB_POINTS : HARMAN_BASE_POINTS;
    let i = 1;
    while (i < points.length - 1 && (points[i]?.freq ?? 20_000) < freqHz) {
        i += 1;
    }
    const a = points[i - 1] ?? points[0];
    const b = points[i] ?? points[points.length - 1];
    if (!a || !b) {
        return -20;
    }
    const t = clamp(Math.log10(freqHz / a.freq) / Math.log10(b.freq / a.freq), 0, 1);
    return a.db + (b.db - a.db) * t;
}

function sampleBinDb(fftData: Float32Array, index: number): number {
    const clampedIdx = clamp(index, 1, fftData.length - 1);
    const val = fftData[clampedIdx] ?? -100;
    if (Number.isFinite(val)) {
        return val;
    }
    return -100;
}

function readBandLevelDb(input: {
    fftData: Float32Array;
    binHz: number;
    fLo: number;
    fCenter: number;
    fHi: number;
}): number {
    const { fftData, binHz, fLo, fCenter, fHi } = input;
    const startBin = Math.max(1, Math.ceil(fLo / binHz));
    const endBin = Math.min(fftData.length - 1, Math.floor(fHi / binHz));

    if (endBin >= startBin) {
        let sum = 0;
        let count = 0;
        for (let bin = startBin; bin <= endBin; bin += 1) {
            sum += sampleBinDb(fftData, bin);
            count += 1;
        }
        if (count > 0) {
            return sum / count;
        }
        return -100;
    }

    const exactBin = fCenter / binHz;
    const loBin = Math.floor(exactBin);
    const hiBin = Math.ceil(exactBin);
    const frac = exactBin - loBin;
    const loDb = sampleBinDb(fftData, loBin);
    const hiDb = sampleBinDb(fftData, hiBin);
    return loDb + (hiDb - loDb) * frac;
}

function formatFreqShort(freqHz: number): string {
    if (freqHz >= 1000) {
        return `${freqHz / 1000}k`;
    }
    return String(freqHz);
}

/** Build SVG paths and 100 log-spaced spectrum bars for the Metering Tonal Balance screen. */
export function buildTonalBalanceData(input: {
    fftData: Float32Array | null;
    fftVersion?: number;
    sampleRate: number;
    fftSize: number;
    target: ProofTarget;
}): TonalBalanceData {
    const { fftData, fftVersion = 0, sampleRate, fftSize, target } = input;
    const xFromFreq = (f: number): number => PLOT_LEFT + ((TONAL_PLOT_RIGHT - PLOT_LEFT) * Math.log10(f / 20)) / 3;
    const yFromDb = (db: number): number => (-db * TONAL_PLOT_TOP) / TONAL_DB_SPAN;

    const targetPoints: Array<readonly [number, number]> = [];
    const upperPoints: Array<readonly [number, number]> = [];
    const lowerPoints: Array<readonly [number, number]> = [];
    for (let i = 0; i < TONAL_CURVE_POINTS; i += 1) {
        const freq = 20 * 1000 ** (i / (TONAL_CURVE_POINTS - 1));
        const x = xFromFreq(freq);
        const goalDb = evaluateTonalTargetDb(freq, target);
        targetPoints.push([x, yFromDb(goalDb)]);
        upperPoints.push([x, yFromDb(goalDb + 3)]);
        lowerPoints.push([x, yFromDb(goalDb - 3)]);
    }

    const targetPath = buildPolyline(targetPoints);
    const bandUpperPath = buildPolyline(upperPoints);
    const bandLowerPath = buildPolyline(lowerPoints);
    const lowerReversedPath = buildPolyline([...lowerPoints].reverse());
    const bandAreaPath = `${bandUpperPath}${lowerReversedPath.replace('M', 'L')}Z`;

    const bars: TonalSpectrumBar[] = [];
    if (fftData !== null && fftData.length > 1 && sampleRate > 0 && fftSize > 0) {
        const binHz = sampleRate / fftSize;
        const barSpan = (TONAL_PLOT_RIGHT - PLOT_LEFT) / TONAL_BAR_COUNT;
        const barWidth = barSpan - 1.5;

        for (let i = 0; i < TONAL_BAR_COUNT; i += 1) {
            const fLo = 20 * 1000 ** (i / TONAL_BAR_COUNT);
            const fHi = 20 * 1000 ** ((i + 1) / TONAL_BAR_COUNT);
            const fCenter = 20 * 1000 ** ((i + 0.5) / TONAL_BAR_COUNT);
            const db = readBandLevelDb({ fftData, binHz, fLo, fCenter, fHi });
            const goalDb = evaluateTonalTargetDb(fCenter, target);
            const y = clamp(yFromDb(db), 0, TONAL_PLOT_TOP);
            const barHeight = Math.max(0, TONAL_PLOT_TOP - y);

            bars.push({
                index: i,
                x: xFromFreq(fCenter) - barSpan / 2 + 0.75,
                y,
                width: barWidth,
                height: barHeight,
                outsideTarget: Math.abs(db - goalDb) > 3,
            });
        }
    }

    return {
        fftVersion,
        height: METERING_TONAL_HEIGHT,
        plotHeight: TONAL_PLOT_TOP,
        plotLeft: PLOT_LEFT,
        plotRight: TONAL_PLOT_RIGHT,
        targetPath,
        bandUpperPath,
        bandLowerPath,
        bandAreaPath,
        bars,
        dbTicks: METERING_TONAL_DB_TICKS.map((v) => ({
            value: v,
            y: Math.round(yFromDb(v)) + 0.5,
            label: `−${-v}`,
        })),
        freqTicks: METERING_TONAL_GRID_FREQS.map((freq) => ({
            freq,
            x: xFromFreq(freq),
            label: formatFreqShort(freq),
        })),
    };
}

/** Format signed gain applied (`outputLufs - inputLufs`), or `'—'` when either reading is absent. */
export function formatGainApplied(inputLufs: number, outputLufs: number): string {
    if (!Number.isFinite(inputLufs) || !Number.isFinite(outputLufs) || inputLufs <= -100 || outputLufs <= -100) {
        return '—';
    }
    return formatSignedDb(outputLufs - inputLufs, { showPlus: true });
}

/** Build SVG coordinates for the Metering Input vs Output gain bar screen. */
export function buildGainBarsData(input: { inputLufs: number; outputLufs: number; height: number }): GainBarsData {
    const { inputLufs, outputLufs, height } = input;
    const cut = METERING_GAIN_HEIGHT - height;
    const y1 = 32 - cut / 4;
    const y2 = 86 - cut * 0.85;
    const xFromLufs = (val: number): number => {
        if (!Number.isFinite(val) || val <= -100) {
            return 14;
        }
        return 14 + ((METERING_SIDE_WIDTH - 28) * clamp(val + 36, 0, 36)) / 36;
    };

    return {
        width: METERING_SIDE_WIDTH,
        height,
        items: [
            {
                label: 'Input',
                y: y1,
                barEndX: xFromLufs(inputLufs),
                valueText: `${formatLoudnessValue(inputLufs)} LUFS`,
                color: 'var(--color-text-tertiary)',
            },
            {
                label: 'Output',
                y: y2,
                barEndX: xFromLufs(outputLufs),
                valueText: `${formatLoudnessValue(outputLufs)} LUFS`,
                color: 'var(--proof-dev)',
            },
        ],
    };
}

/** Build SVG arc, tick, and needle geometry for the Metering correlation gauge. */
export function buildCorrelationGaugeData(correlation: number): CorrelationGaugeData {
    const width = METERING_SIDE_WIDTH;
    const height = METERING_CORR_HEIGHT;
    const ax = width / 2;
    const ay = height + 40;
    const ar = 128;

    const pointAt = (v: number, radius: number): readonly [number, number] => {
        const angle = v * 0.74;
        return [ax + Math.sin(angle) * radius, ay - Math.cos(angle) * radius];
    };
    const fmt = (v: number, radius: number): string => {
        const [x, y] = pointAt(v, radius);
        return `${x.toFixed(1)} ${y.toFixed(1)}`;
    };

    let ticksPath = '';
    for (let i = 0; i <= 20; i += 1) {
        const v = i / 10 - 1;
        const outerR = ar + (i % 5 !== 0 ? 4 : 8);
        ticksPath += `M${fmt(v, ar)}L${fmt(v, outerR)}`;
    }

    let safe = 0;
    if (Number.isFinite(correlation)) {
        safe = clamp(correlation, -1, 1);
    }
    const needlePath = `M${fmt(safe, 52)}L${fmt(safe, ar + 4)}`;

    return {
        width,
        height,
        outerArcPath: `M${fmt(-1, ar)}A${ar} ${ar} 0 0 1 ${fmt(1, ar)}`,
        negArcPath: `M${fmt(-1, ar - 5)}A${ar - 5} ${ar - 5} 0 0 1 ${fmt(0, ar - 5)}`,
        posArcPath: `M${fmt(0, ar - 5)}A${ar - 5} ${ar - 5} 0 0 1 ${fmt(1, ar - 5)}`,
        ticksPath,
        needlePath,
        labels: METERING_CORR_LABELS.map(([text, v]) => {
            const [x, y] = pointAt(v, ar + 18);
            return { text, x, y: y + 4 };
        }),
    };
}
