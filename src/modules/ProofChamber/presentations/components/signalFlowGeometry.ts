import { resolveToken } from '#/utils/UI/resolveToken';

import { type ProofChamberEngineState } from '../../models/ProofChamberState';

import {
    FDN_SWAY_RATES,
    PLATE_REF_RATE,
    REVERSE_EXAMPLE_HITS,
    SAMPLES_PER_MS,
    SIGNAL_FLOW_HIGH_HZ,
    SIGNAL_FLOW_LOW_HZ,
    SIGNAL_FLOW_SAMPLE_RATE,
    SIGNAL_FLOW_TAU,
    SPRING_DISPERSION_STAGES,
    buildDecayEq,
    computeEarlyTapOffsets,
    computeFdnLineLengths,
    computeFdnLineLossDb,
    computeLoopModel,
    computeSignalFlowWindowMs,
    computeSpringDispersion,
    engineKindOf,
    isPlateFrozen,
    type SignalFlowEngineKind,
} from './signalFlowModel';
import { buildPlateScene } from './signalFlowPlateGeometry';
import {
    BAND_FILL,
    BAND_RIM,
    type SceneAccumulator,
    SIGNAL_FLOW_HEIGHT,
    type SignalFlowMetrics,
    type SignalFlowScene,
    type SignalFlowTick,
    coreShade,
    createSceneAccumulator,
    pushDots,
    pushLabels,
    pushPaths,
} from './signalFlowSceneTypes';

export {
    SIGNAL_FLOW_FULL_WIDTH,
    SIGNAL_FLOW_HEIGHT,
    type SignalFlowClipRect,
    type SignalFlowDot,
    type SignalFlowGradient,
    type SignalFlowLabel,
    type SignalFlowMetrics,
    type SignalFlowPath,
    type SignalFlowScene,
    type SignalFlowTick,
} from './signalFlowSceneTypes';

const AXIS_STEP_OPTIONS = [20, 50, 100, 200, 500, 1000] as const;
const ABOUT_TEXT: Record<SignalFlowEngineKind, string> = {
    plate: 'Two tank halves feeding each other over time, with both outputs',
    fdn: 'Parallel delay lines, mixed together at the end of every pass, with both outputs',
    spring: 'Echoes along one spring by frequency and time, with both outputs',
    reverse: 'Example hits going in and the same hits played backwards',
};

function computeMetrics(width: number): SignalFlowMetrics {
    const l = 100;
    const r = Math.max(l + 120, width - 64);
    return { l, r, top: 72, bot: 374, rail: 54, a: 90, b: 308, mid: 199, swayX: width - 16 };
}

type FdnLineParams = {
    readonly count: 8 | 16;
    readonly index: number;
    readonly delaySamples: number;
    readonly predelay: number;
    readonly decay: number;
    readonly damping: number;
    readonly modDepth: number;
    readonly params: ProofChamberEngineState;
};

type FdnPassRenderInput = {
    readonly count: 8 | 16;
    readonly index: number;
    readonly y: number;
    readonly firstLineY: number;
    readonly lastLineY: number;
    readonly halfH: number;
    readonly startMs: number;
    readonly lenMs: number;
    readonly lo: number;
    readonly hi: number;
};

function addFdnPass(acc: SceneAccumulator, pass: FdnPassRenderInput): void {
    const x0 = acc.xOf(pass.startMs) + 1;
    const x1 = Math.min(acc.metrics.r, acc.xOf(pass.startMs + pass.lenMs) - 1);
    if (x1 > x0) {
        const wStr = (x1 - x0).toFixed(1);
        const x0Str = x0.toFixed(1);
        const x1Str = x1.toFixed(1);
        const coreTop = (pass.y - pass.halfH * pass.hi).toFixed(2);
        const coreH = (2 * pass.halfH * pass.hi).toFixed(2);
        const bandTop = (pass.y - pass.halfH * pass.lo).toFixed(2);
        const bandH = (2 * pass.halfH * pass.lo).toFixed(2);
        pushPaths(
            acc,
            'band',
            {
                d: `M${x0Str} ${bandTop}H${x1Str}v${bandH}H${x0Str}Z`,
                fill: BAND_FILL,
                stroke: BAND_RIM,
                strokeWidth: 0.7,
            },
            {
                d: `M${x0Str} ${coreTop}h${wStr}v${coreH}h-${wStr}Z`,
                fill: coreShade(pass.hi),
                stroke: 'none',
            }
        );
    }
    if (pass.startMs + pass.lenMs < acc.maxMs) {
        const xEnd = Number(acc.xOf(pass.startMs + pass.lenMs).toFixed(1));
        pushPaths(acc, 'over', {
            d: `M${xEnd} ${pass.firstLineY}V${pass.lastLineY}`,
            fill: 'none',
            stroke: 'var(--color-text-primary)',
            opacity: Number((0.16 * pass.lo).toFixed(2)),
        });
        pushDots(acc, {
            cx: xEnd,
            cy: pass.y,
            r: pass.count > 8 ? 2 : 2.6,
            fill: 'var(--color-part-ivory)',
            opacity: Number(pass.lo.toFixed(2)),
        });
        if (pass.index < 2) {
            const topTap = `M${xEnd} ${pass.y}V${acc.metrics.top + 1}`;
            const botTap = `M${xEnd} ${pass.lastLineY}V${acc.metrics.bot - acc.metrics.rail}`;
            pushPaths(acc, 'over', {
                d: `${topTap}${botTap}`,
                fill: 'none',
                stroke: 'var(--color-part-lavender)',
                opacity: Number(pass.lo.toFixed(2)),
            });
        }
    }
}

function addFdnLine(acc: SceneAccumulator, line: FdnLineParams): void {
    const pitch = (acc.metrics.b - acc.metrics.a) / line.count;
    const halfH = pitch * 0.31;
    const t60 = 0.1 * 300 ** line.decay;
    const th = t60 * 2 ** (-line.damping / 0.3);
    const yOf = (idx: number): number => acc.metrics.a + pitch * (idx + 0.5);
    const lenMs = line.delaySamples / SAMPLES_PER_MS;
    const gl = 10 ** ((-3 * line.delaySamples) / SIGNAL_FLOW_SAMPLE_RATE / t60);
    const gh = 10 ** ((-3 * line.delaySamples) / SIGNAL_FLOW_SAMPLE_RATE / th);
    const eq = buildDecayEq((hz) => computeFdnLineLossDb(gl, gh, hz), line.params).at;
    const stepLo = 10 ** (-(computeFdnLineLossDb(gl, gh, SIGNAL_FLOW_LOW_HZ) - eq(SIGNAL_FLOW_LOW_HZ)) / 20);
    const stepHi = 10 ** (-(computeFdnLineLossDb(gl, gh, SIGNAL_FLOW_HIGH_HZ) - eq(SIGNAL_FLOW_HIGH_HZ)) / 20);
    const y = yOf(line.index);
    const firstLineY = yOf(0);
    const lastLineY = yOf(line.count - 1);
    let lo = line.index < line.count / 2 ? 1 : 0.8;
    let hi = lo;
    for (let t = line.predelay; t < acc.maxMs; t += lenMs) {
        addFdnPass(acc, {
            count: line.count,
            index: line.index,
            y,
            firstLineY,
            lastLineY,
            halfH,
            startMs: t,
            lenMs,
            lo,
            hi,
        });
        lo *= stepLo;
        hi *= stepHi;
    }
    const swayRate = FDN_SWAY_RATES[line.index] ?? 0;
    pushLabels(
        acc,
        { x: acc.metrics.l - 14, y: y + 4, text: `${lenMs.toFixed(1)} ms`, anchor: 'end' },
        {
            x: acc.metrics.swayX,
            y: y + 4,
            text: `${swayRate.toFixed(1)} Hz`,
            anchor: 'end',
            opacity: line.modDepth > 0 ? 1 : 0.5,
        }
    );
}

function buildFdnScene(acc: SceneAccumulator, params: ProofChamberEngineState): void {
    const count: 8 | 16 = params.algorithm === 'fdn-8' ? 8 : 16;
    const lengths = computeFdnLineLengths(count, params.size);
    const pitch = (acc.metrics.b - acc.metrics.a) / count;
    const yOf = (k: number): number => acc.metrics.a + pitch * (k + 0.5);

    pushPaths(acc, 'band', {
        d: `M${acc.xOf(0)} ${acc.metrics.mid}H${acc.xOf(params.predelay)}V${yOf(0)}V${yOf(count - 1)}`,
        fill: 'none',
        stroke: 'var(--color-part-steel)',
        strokeWidth: 2,
    });
    for (let k = 0; k < count; k += 1) {
        addFdnLine(acc, {
            count,
            index: k,
            delaySamples: lengths[k] ?? 1,
            predelay: params.predelay,
            decay: params.decay,
            damping: params.damping,
            modDepth: params.modDepth,
            params,
        });
    }
    pushLabels(acc, {
        x: acc.metrics.swayX,
        y: acc.metrics.top - 2,
        text: 'Sway',
        anchor: 'end',
        title: "How often each line's length moves; Mod depth sets how far, up to ±0.2 ms",
    });
}

type SpringGeometryConfig = {
    readonly nyquist: number;
    readonly freqs: readonly number[];
    readonly yFreq: (hz: number) => number;
    readonly front: (k: number, hz: number) => number;
    readonly level: (k: number, hz: number) => number;
};

function addSpringPass(acc: SceneAccumulator, k: number, cfg: SpringGeometryConfig): void {
    const xTap = acc.xOf(cfg.front(k, 40));
    const lv = cfg.level(k, 1000);
    for (let hz = 1000; hz < cfg.nyquist; hz += 1000) {
        const x0 = acc.xOf(cfg.front(k, hz));
        const x1 = Math.min(acc.metrics.r, acc.xOf(cfg.front(k + 1, hz)));
        if (x0 < x1) {
            const fLv = cfg.level(k, hz);
            pushPaths(acc, 'under', {
                d: `M${x0.toFixed(1)} ${cfg.yFreq(hz).toFixed(1)}H${x1.toFixed(1)}`,
                fill: 'none',
                stroke: 'var(--color-part-orange)',
                strokeWidth: Number((0.4 + 1.6 * fLv).toFixed(2)),
                opacity: Number((0.15 + 0.45 * fLv).toFixed(2)),
            });
        }
    }
    const gradId = `lv${acc.gradients.length}`;
    acc.gradients.push({
        id: gradId,
        x1: 0,
        y1: 1,
        x2: 0,
        y2: 0,
        gradientUnits: 'objectBoundingBox',
        stops: [0, 0.25, 0.5, 0.75, 1].map((q) => ({
            offset: String(q),
            color: coreShade(cfg.level(k, Math.max(40, q * cfg.nyquist))),
        })),
    });
    const edge = cfg.freqs.map((hz) => `${acc.xOf(cfg.front(k, hz)).toFixed(1)} ${cfg.yFreq(hz).toFixed(1)}`);
    const back = [...cfg.freqs]
        .reverse()
        .map((hz) => `${(acc.xOf(cfg.front(k, hz)) + 15 * cfg.level(k, hz)).toFixed(1)} ${cfg.yFreq(hz).toFixed(1)}`);
    pushPaths(
        acc,
        'band',
        { d: `M${edge.join('L')}L${back.join('L')}Z`, fill: `url(#${gradId})`, stroke: BAND_RIM },
        {
            d: `M${edge.join('L')}`,
            fill: 'none',
            stroke: 'var(--color-part-orange)',
            strokeWidth: 1.4,
            opacity: Number((0.3 + 0.7 * lv).toFixed(2)),
        }
    );
    const rightTap = k > 0 ? `M${xTap} ${acc.metrics.b}V${acc.metrics.bot - acc.metrics.rail}` : '';
    pushPaths(acc, 'over', {
        d: `M${xTap} ${acc.metrics.a}V${acc.metrics.top + 1}${rightTap}`,
        fill: 'none',
        stroke: 'var(--color-part-lavender)',
        opacity: Number((0.3 + 0.7 * lv).toFixed(2)),
    });
}

function buildSpringScene(acc: SceneAccumulator, params: ProofChamberEngineState): void {
    const loopInfo = computeLoopModel(params);
    const eq = buildDecayEq(loopInfo.lossAt, params).at;
    const len = 50 + 250 * params.size;
    const nyquist = SIGNAL_FLOW_SAMPLE_RATE / 2;
    const disp = computeSpringDispersion(params.diffusion);
    const yFreq = (hz: number): number => acc.metrics.b - ((acc.metrics.b - acc.metrics.a) * hz) / nyquist;
    const bend = (hz: number): number => {
        const denom = 1 + disp * disp + 2 * disp * Math.cos((SIGNAL_FLOW_TAU * hz) / SIGNAL_FLOW_SAMPLE_RATE);
        return (SPRING_DISPERSION_STAGES * (1 - disp * disp)) / denom / SAMPLES_PER_MS;
    };
    const front = (k: number, hz: number): number => params.predelay + k * len + (k + 1) * bend(hz);
    const level = (k: number, hz: number): number => 10 ** ((-k * Math.max(0, loopInfo.lossAt(hz) - eq(hz))) / 20);
    const freqs = Array.from({ length: 111 }, (_, i) => Math.min(nyquist * 0.998, 40 + ((nyquist - 40) * i) / 110));

    acc.clipRect = { x: acc.metrics.l, y: 0, width: acc.metrics.r - acc.metrics.l, height: 400 };
    pushPaths(acc, 'band', {
        d: `M${acc.xOf(0)} ${acc.metrics.mid}H${acc.xOf(params.predelay)}`,
        fill: 'none',
        stroke: 'var(--color-part-steel)',
        strokeWidth: 2,
    });
    const cfg: SpringGeometryConfig = { nyquist, freqs, yFreq, front, level };
    for (let k = 0; front(k, 40) < acc.maxMs; k += 1) {
        addSpringPass(acc, k, cfg);
    }
    for (const [hz, label] of [
        [5000, '5 kHz'],
        [10_000, '10 kHz'],
        [15_000, '15 kHz'],
        [20_000, '20 kHz'],
    ] as const) {
        pushLabels(acc, { x: acc.metrics.l - 14, y: yFreq(hz) + 4, text: label, anchor: 'end' });
    }
}

function buildReverseScene(acc: SceneAccumulator, params: ProofChamberEngineState): void {
    const windowMs = 500 + 2500 * params.size;
    const y0 = acc.metrics.top + 4;
    const y1 = acc.metrics.bot - acc.metrics.rail - 4;
    const midY = (y0 + y1) / 2;
    acc.clipRect = { x: acc.metrics.l - 3, y: 0, width: acc.metrics.r - acc.metrics.l + 3, height: 400 };

    for (let a = windowMs; a < acc.maxMs + windowMs; a += windowMs - 15) {
        pushPaths(acc, 'over', {
            d: `M${acc.xOf(a)} ${acc.metrics.top}V${acc.metrics.bot}`,
            fill: 'none',
            stroke: 'var(--color-part-steel)',
            strokeWidth: 1.2,
        });
        for (let e = 0; e < windowMs; e += windowMs / 36) {
            if (a - e <= acc.maxMs) {
                const xi = acc.xOf(a - e).toFixed(1);
                const xo = acc.xOf(a + e).toFixed(1);
                pushPaths(acc, 'band', {
                    d: `M${xi} ${y0}C${xi} ${midY} ${xo} ${midY} ${xo} ${y1}`,
                    fill: 'none',
                    stroke: 'var(--color-part-orange)',
                    opacity: 0.3,
                });
            }
        }
        for (let k = Math.ceil((a - windowMs) / 500); k * 500 < a; k += 1) {
            const e = a - k * 500;
            const amp = REVERSE_EXAMPLE_HITS[k % REVERSE_EXAMPLE_HITS.length] ?? 0;
            if (a - e <= acc.maxMs && e <= windowMs) {
                const xi = acc.xOf(a - e);
                const xo = acc.xOf(a + e);
                pushPaths(acc, 'over', {
                    d: `M${xi} ${y0}C${xi} ${midY} ${xo} ${midY} ${xo} ${y1}`,
                    fill: 'none',
                    stroke: 'var(--color-part-orange)',
                    strokeWidth: Number((1 + 4 * amp * params.decay).toFixed(1)),
                    opacity: Number((0.35 + 0.65 * amp).toFixed(2)),
                });
            }
        }
    }
}

export function computeSignalFlowScene(params: ProofChamberEngineState, width: number): SignalFlowScene {
    const metrics = computeMetrics(width);
    const kind = engineKindOf(params.algorithm);
    const maxMs = computeSignalFlowWindowMs(params);
    const xOf = (ms: number): number => metrics.l + ((metrics.r - metrics.l) * ms) / maxMs;
    const step = AXIS_STEP_OPTIONS.find((v) => ((metrics.r - metrics.l) * v) / maxMs >= 74) ?? 1000;
    const isSeconds = maxMs > 2000;
    const gridPaths: string[] = [];
    const ticks: SignalFlowTick[] = [];
    for (let t = 0; t <= maxMs; t += step) {
        const x = xOf(t);
        gridPaths.push(`M${x} 18V${metrics.bot}`);
        const value = isSeconds ? t / 1000 : t;
        let unit = '';
        if (t + step > maxMs) {
            unit = isSeconds ? ' s' : ' ms';
        }
        ticks.push({ x, text: `${value}${unit}` });
    }
    const acc = createSceneAccumulator(metrics, maxMs, xOf);
    if (kind === 'plate') {
        buildPlateScene(acc, params);
    } else if (kind === 'fdn') {
        buildFdnScene(acc, params);
    } else if (kind === 'spring') {
        buildSpringScene(acc, params);
    } else {
        buildReverseScene(acc, params);
    }
    return {
        width,
        height: SIGNAL_FLOW_HEIGHT,
        metrics,
        windowMs: maxMs,
        kind,
        ariaLabel: ABOUT_TEXT[kind],
        gridPaths,
        ticks,
        railPath: `M${metrics.l} ${metrics.top + 0.5}H${metrics.r}M${metrics.l} ${metrics.bot + 0.5}H${metrics.r}`,
        sideLabels: [
            {
                id: 'side-top',
                x: metrics.l - 14,
                y: metrics.top - 2,
                text: kind === 'reverse' ? 'In' : 'Left out',
                anchor: 'end',
            },
            {
                id: 'side-bot',
                x: metrics.l - 14,
                y: metrics.bot - 2,
                text: kind === 'reverse' ? 'Out' : 'Right out',
                anchor: 'end',
            },
        ],
        clipRect: acc.clipRect,
        gradients: acc.gradients,
        underPaths: acc.underPaths,
        bandPaths: acc.bandPaths,
        overPaths: acc.overPaths,
        dots: acc.dots,
        labels: acc.labels,
    };
}

function peakSampleInRange(samples: Float32Array, start: number, end: number): number {
    let peak = 0;
    for (let k = start; k < end; k += 1) {
        const abs = Math.abs(samples[k] ?? 0);
        if (abs > peak) {
            peak = abs;
        }
    }
    return peak;
}

type ChannelPaintInput = {
    readonly samples: Float32Array;
    readonly baseY: number;
    readonly lateStartMs: number;
    readonly seen: ReadonlySet<number>;
    readonly mainColor: string;
    readonly reflColor: string;
};

function paintChannelBars(ctx: CanvasRenderingContext2D, scene: SignalFlowScene, channel: ChannelPaintInput): void {
    const { l, r, rail } = scene.metrics;
    const barCount = Math.round((r - l) * 2);
    for (let i = 0; i < barCount; i += 1) {
        const start = Math.floor((i / barCount) * channel.samples.length);
        const end = Math.floor(((i + 1) / barCount) * channel.samples.length);
        const peak = peakSampleInRange(channel.samples, start, end);
        const barH = rail * Math.min(1, 1 + (20 * Math.log10(peak + 1e-9)) / 60);
        if (barH <= 0) {
            continue;
        }
        const isRefl = channel.seen.has(i) || (i / barCount) * scene.windowMs < channel.lateStartMs;
        ctx.fillStyle = isRefl ? channel.reflColor : channel.mainColor;
        ctx.globalAlpha = isRefl ? 1 : 0.78;
        ctx.fillRect(l + i / 2, channel.baseY - barH, 0.5, barH);
    }
}

function buildEarlyReflectionBins(
    earlyTaps: readonly { readonly sample: number }[],
    predelayMs: number,
    sampleCount: number,
    barCount: number
): Set<number> {
    const seen = new Set<number>();
    for (const tap of earlyTaps) {
        seen.add(Math.floor(((predelayMs * SAMPLES_PER_MS + tap.sample) / sampleCount) * barCount));
    }
    return seen;
}

function computeLateOnsetMs(
    params: ProofChamberEngineState,
    kind: SignalFlowEngineKind,
    channelIndex: number,
    firstLineMs: number
): number {
    const plateOffset = ((channelIndex === 1 ? 353 : 266) / PLATE_REF_RATE) * 1000;
    if (kind === 'fdn') {
        return params.predelay + firstLineMs;
    }
    return params.predelay + plateOffset;
}

type EarlyPaintState = {
    readonly hasEarly: boolean;
    readonly earlyTaps: readonly { readonly sample: number }[];
    readonly firstLineMs: number;
    readonly barCount: number;
    readonly outColor: string;
    readonly reflColor: string;
    readonly quietColor: string;
};

function buildEarlyPaintState(params: ProofChamberEngineState, scene: SignalFlowScene): EarlyPaintState {
    const { l, r } = scene.metrics;
    const hasEarly = (scene.kind === 'plate' && !isPlateFrozen(params)) || scene.kind === 'fdn';
    return {
        hasEarly,
        earlyTaps: hasEarly ? computeEarlyTapOffsets(params.size) : [],
        firstLineMs: scene.kind === 'fdn' ? (computeFdnLineLengths(8, params.size)[0] ?? 0) / SAMPLES_PER_MS : 0,
        barCount: Math.round((r - l) * 2),
        outColor: resolveToken('--color-part-lavender', '#b3a3cb'),
        reflColor: resolveToken('--color-part-steel', '#86a3bf'),
        quietColor: resolveToken('--color-text-tertiary', '#a39e98'),
    };
}

export function paintSignalFlowCanvas(
    ctx: CanvasRenderingContext2D,
    params: ProofChamberEngineState,
    scene: SignalFlowScene,
    response: readonly [Float32Array, Float32Array]
): void {
    const { top, bot } = scene.metrics;
    ctx.setTransform(2, 0, 0, 2, 0, 0);
    ctx.clearRect(0, 0, scene.width, scene.height);

    const state = buildEarlyPaintState(params, scene);
    for (let ch = 0; ch < 2; ch += 1) {
        const samples = response[ch];
        if (!samples || samples.length === 0) {
            continue;
        }
        const seen = buildEarlyReflectionBins(state.earlyTaps, params.predelay, samples.length, state.barCount);
        const lateStartMs = state.hasEarly ? computeLateOnsetMs(params, scene.kind, ch, state.firstLineMs) : 0;
        const mainColor = scene.kind === 'reverse' && ch === 0 ? state.quietColor : state.outColor;
        paintChannelBars(ctx, scene, {
            samples,
            baseY: ch === 1 ? bot : top,
            lateStartMs,
            seen,
            mainColor,
            reflColor: state.reflColor,
        });
    }
    ctx.globalAlpha = 1;
}
