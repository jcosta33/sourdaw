import { type ProofChamberEngineState } from '../../models/ProofChamberState';

import {
    PLATE_HALF_DELAYS,
    PLATE_INPUT_DIFFUSER_DELAYS,
    PLATE_LEFT_TAPS,
    PLATE_REF_RATE,
    PLATE_RIGHT_TAPS,
    SIGNAL_FLOW_HIGH_HZ,
    SIGNAL_FLOW_LOW_HZ,
    buildDecayEq,
    computeLoopModel,
    computePlateTankGain,
    isPlateFrozen,
    isPlateShimmerActive,
} from './signalFlowModel';
import {
    PRE_FILL,
    type SceneAccumulator,
    pushArcs,
    pushBand,
    pushDots,
    pushLabels,
    pushPaths,
    smoothStep,
} from './signalFlowSceneTypes';

const PLATE_LANES = [147, 251] as const;
const PLATE_HALF_HEIGHT = 25;

type PlatePass = { readonly side: 0 | 1; readonly t: number; readonly lo: number; readonly hi: number };

type PlatePassInfo = {
    readonly strandIndex: 0 | 1;
    readonly passIndex: number;
    readonly t0: number;
    readonly len: readonly [readonly number[], readonly number[]];
    readonly whole: readonly [number, number];
    readonly damp: readonly [number, number];
    readonly shimmerScale: number;
    readonly apGain: number;
};

type PlatePassContext = {
    readonly pass: PlatePass;
    readonly at: readonly number[];
    readonly info: PlatePassInfo;
};

function findLastPassIndex(
    passes: readonly { readonly t: number }[],
    xOf: (ms: number) => number,
    x: number,
    crossWidth: number
): number {
    for (let index = passes.length - 1; index >= 0; index -= 1) {
        const item = passes[index];
        if (item && xOf(item.t) - crossWidth <= x) {
            return index;
        }
    }
    return 0;
}

function buildPlatePassLists(
    t0: number,
    maxMs: number,
    whole: readonly [number, number],
    stepGain: { readonly lo: number; readonly hi: number }
): readonly [readonly PlatePass[], readonly PlatePass[]] {
    const lists: [PlatePass[], PlatePass[]] = [[], []];
    for (const start of [0, 1] as const) {
        let t = t0;
        let side: 0 | 1 = start;
        let lo = 1;
        let hi = 1;
        while (t < maxMs && lists[start].length < 12) {
            lists[start].push({ side, t, lo, hi });
            lo *= stepGain.lo;
            hi *= stepGain.hi;
            t += whole[side];
            side = side === 0 ? 1 : 0;
        }
    }
    return lists;
}

function buildPlateStrandPoints(
    acc: SceneAccumulator,
    passes: readonly PlatePass[],
    strandConfig: {
        readonly t0: number;
        readonly len: readonly [readonly number[], readonly number[]];
        readonly damp: readonly [number, number];
        readonly shimmerScale: number;
    }
): [number, number, number, number][] {
    const crossW = 10;
    const pts: [number, number, number, number][] = [];
    const endX = acc.xOf(acc.maxMs);
    for (let x = acc.xOf(strandConfig.t0); x <= endX; x += 1) {
        const index = findLastPassIndex(passes, acc.xOf, x, crossW);
        const pass = passes[index];
        if (!pass) {
            continue;
        }
        const prev = passes[index - 1];
        let u = smoothStep((x - acc.xOf(pass.t)) / 7);
        if (index > 0) {
            u = smoothStep((x - acc.xOf(pass.t) + crossW) / (2 * crossW));
        }
        const fromY = prev ? PLATE_LANES[prev.side] : acc.metrics.mid;
        const [b0 = 0, b1 = 0, b2 = 0] = strandConfig.len[pass.side];
        const dm = smoothStep((x - acc.xOf(pass.t + b0 + b1) + 3) / 6);
        const sm = 1 + (strandConfig.shimmerScale - 1) * smoothStep((x - acc.xOf(pass.t + b0 + b1 + b2) + 3) / 6);
        const wasLo = prev ? prev.lo * strandConfig.damp[0] * strandConfig.shimmerScale : pass.lo;
        const wasHi = prev ? prev.hi * strandConfig.damp[1] * strandConfig.shimmerScale : pass.hi;
        let lvLo = pass.lo * (1 + (strandConfig.damp[0] - 1) * dm) * sm;
        let lvHi = pass.hi * (1 + (strandConfig.damp[1] - 1) * dm) * sm;
        if (u < 1) {
            lvLo = wasLo + (pass.lo - wasLo) * u;
            lvHi = wasHi + (pass.hi - wasHi) * u;
        }
        pts.push([
            x,
            fromY + (PLATE_LANES[pass.side] - fromY) * u,
            PLATE_HALF_HEIGHT * lvLo,
            PLATE_HALF_HEIGHT * lvHi,
        ]);
    }
    return pts;
}

function addPlatePassArcsAndCuts(acc: SceneAccumulator, params: ProofChamberEngineState, ctx: PlatePassContext): void {
    const { pass, at, info } = ctx;
    const y = PLATE_LANES[pass.side];
    const startOffset = info.passIndex > 0 ? 8 : 5;
    const [at0 = 0, at1 = 0, at2 = 0, at3 = 0] = at;
    if (at1 <= acc.maxMs) {
        const bounds = { x0: acc.xOf(at0) + startOffset, x1: acc.xOf(at1), y, h: PLATE_HALF_HEIGHT * pass.lo };
        pushArcs(acc, bounds, 0.7 * params.density, pass.lo);
    }
    if (at3 <= acc.maxMs) {
        const bounds = { x0: acc.xOf(at2), x1: acc.xOf(at3), y, h: PLATE_HALF_HEIGHT * pass.lo * info.damp[0] };
        pushArcs(acc, bounds, info.apGain, pass.lo);
    }
    for (const cutMs of [at1, at2, at3]) {
        if (cutMs <= acc.maxMs && acc.xOf(cutMs) < acc.metrics.r - 2) {
            pushPaths(acc, 'over', {
                d: `M${acc.xOf(cutMs)} ${y - PLATE_HALF_HEIGHT * pass.lo}v${2 * PLATE_HALF_HEIGHT * pass.lo}`,
                fill: 'none',
                stroke: 'var(--color-card-floor)',
                strokeWidth: 1.5,
            });
        }
    }
}

function addPlatePassShimmer(acc: SceneAccumulator, params: ProofChamberEngineState, ctx: PlatePassContext): void {
    const { pass, at, info } = ctx;
    const at3 = at[3] ?? 0;
    const at4 = at[4] ?? acc.maxMs;
    if (!isPlateShimmerActive(params) || at3 > acc.maxMs) {
        return;
    }
    const y = PLATE_LANES[pass.side];
    const x0 = acc.xOf(at3);
    const x1 = acc.xOf(Math.min(acc.maxMs, at4)) - 14;
    const w = Number(((5 * pass.lo * params.shimmerAmount) / (1 + params.shimmerAmount) + 0.8).toFixed(1));
    if (info.passIndex === 0 && info.strandIndex === pass.side) {
        pushLabels(acc, {
            x: (x0 + x1) / 2,
            y: y - PLATE_HALF_HEIGHT * info.damp[0] * info.shimmerScale - 13,
            text: params.shimmerPitch >= 0.5 ? '+12' : '+7',
            anchor: 'middle',
            halo: true,
            title: 'Shimmer adds this many semitones on every pass',
        });
    }
    const baseY = y - PLATE_HALF_HEIGHT * pass.lo * info.damp[0] * info.shimmerScale;
    for (let n = 0; n <= Math.min(info.passIndex, 2); n += 1) {
        pushPaths(acc, 'over', {
            d: `M${x0} ${baseY}q4 ${-7 - 6 * n} 12 ${-7 - 6 * n}H${x1}`,
            fill: 'none',
            stroke: 'var(--color-part-red)',
            strokeWidth: w,
        });
    }
}

function addPlatePassTaps(acc: SceneAccumulator, ctx: PlatePassContext): void {
    const { pass, at, info } = ctx;
    const y = PLATE_LANES[pass.side];
    const tapGroups = [
        { taps: PLATE_LEFT_TAPS, up: true },
        { taps: PLATE_RIGHT_TAPS, up: false },
    ] as const;
    for (const group of tapGroups) {
        const targetY = group.up ? acc.metrics.top + 1 : acc.metrics.bot - acc.metrics.rail;
        const sign = group.up ? -1 : 1;
        for (const [line, pos] of group.taps) {
            if (Math.floor(line / 3) !== pass.side) {
                continue;
            }
            const t = (at[(line % 3) + 1] ?? 0) + (pos / PLATE_REF_RATE) * 1000;
            const x = acc.xOf(t);
            if (t > acc.maxMs || x < acc.xOf(info.t0) + 12) {
                continue;
            }
            pushPaths(acc, 'under', {
                d: `M${x.toFixed(1)} ${y}V${targetY}`,
                fill: 'none',
                stroke: 'var(--color-part-lavender)',
                opacity: Number((0.15 + 0.4 * pass.lo ** 2).toFixed(2)),
            });
            const stageMod = line % 3 === 0 ? 1 : info.damp[0];
            const stageShim = line % 3 === 2 ? info.shimmerScale : 1;
            pushDots(acc, {
                cx: Number(x.toFixed(1)),
                cy: Number((y + sign * (PLATE_HALF_HEIGHT * pass.lo * stageMod * stageShim - 5)).toFixed(2)),
                r: 1.7,
                fill: 'var(--color-part-ivory)',
                title: `Read by the ${group.up ? 'left' : 'right'} output`,
            });
        }
    }
}

function addFirstPassSegmentLabels(
    acc: SceneAccumulator,
    params: ProofChamberEngineState,
    ctx: PlatePassContext
): void {
    const { pass, at, info } = ctx;
    const y = PLATE_LANES[pass.side];
    const ty = pass.side === 1 ? y + PLATE_HALF_HEIGHT + 34 : y - PLATE_HALF_HEIGHT - 27;
    let sway = '';
    if (!isPlateFrozen(params) && params.modDepth > 0) {
        sway = ` ±${(((8 * params.modDepth) / PLATE_REF_RATE) * 1000).toFixed(1)}`;
    }
    const prefixes = ['', 'Delay ', 'Diffuser ', 'Delay '] as const;
    const segments = info.len[pass.side];
    for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
        const val = segments[segIdx] ?? 0;
        const startMs = at[segIdx] ?? 0;
        const endMs = at[segIdx + 1] ?? acc.maxMs;
        if (acc.xOf(endMs) >= acc.metrics.r) {
            continue;
        }
        const offset = segIdx > 0 ? 0 : 3;
        const suffix = segIdx > 0 ? '' : sway;
        const segX = (acc.xOf(startMs) + acc.xOf(endMs)) / 2 + offset;
        pushLabels(acc, {
            x: segX,
            y: ty,
            text: `${prefixes[segIdx] ?? ''}${val.toFixed(0)}${suffix} ms`,
            anchor: 'middle',
            halo: true,
        });
    }
}

function addPlatePassLabels(acc: SceneAccumulator, params: ProofChamberEngineState, ctx: PlatePassContext): void {
    const { pass, info } = ctx;
    if (info.passIndex === 0 && info.strandIndex === pass.side) {
        addFirstPassSegmentLabels(acc, params, ctx);
    }
    if (info.passIndex > 0 && acc.xOf(pass.t) + 90 < acc.metrics.r && info.strandIndex === 0) {
        const gain = isPlateFrozen(params) ? 1 : params.decay;
        pushLabels(acc, {
            x: acc.xOf(pass.t) + 20,
            y: acc.metrics.mid + 4,
            text: `×${gain.toFixed(3)}`,
            anchor: 'start',
        });
    }
}

function addPlateInputPath(acc: SceneAccumulator, params: ProofChamberEngineState, t0: number): void {
    const ms = (d: number): number => (d / PLATE_REF_RATE) * 1000;
    const pre = params.predelay;
    if (isPlateFrozen(params)) {
        pushPaths(
            acc,
            'band',
            {
                d: `M${acc.xOf(0)} ${acc.metrics.mid}H${acc.xOf(t0) - 6}`,
                fill: 'none',
                stroke: 'var(--color-text-primary)',
                strokeDasharray: '3 4',
                opacity: 0.17,
            },
            {
                d: `M${acc.xOf(t0) - 6} ${acc.metrics.mid - PLATE_HALF_HEIGHT}v${2 * PLATE_HALF_HEIGHT}`,
                fill: 'none',
                stroke: 'var(--color-part-steel)',
                strokeWidth: 2,
            }
        );
        return;
    }
    pushBand(acc, [
        [acc.xOf(pre), acc.metrics.mid, PLATE_HALF_HEIGHT, PLATE_HALF_HEIGHT],
        [acc.xOf(t0) + 2, acc.metrics.mid, PLATE_HALF_HEIGHT, PLATE_HALF_HEIGHT],
    ]);
    if (pre > 0) {
        const preX = acc.xOf(0);
        const topY = acc.metrics.mid - PLATE_HALF_HEIGHT;
        pushPaths(acc, 'band', {
            d: `M${preX} ${topY}H${acc.xOf(pre)}v${2 * PLATE_HALF_HEIGHT}H${preX}Z`,
            fill: PRE_FILL,
            stroke: 'var(--color-part-steel)',
        });
    }
    let cursor = pre;
    for (let i = 0; i < PLATE_INPUT_DIFFUSER_DELAYS.length; i += 1) {
        const xA = acc.xOf(cursor);
        cursor += ms(PLATE_INPUT_DIFFUSER_DELAYS[i] ?? 0);
        const xB = acc.xOf(cursor);
        pushPaths(acc, 'band', {
            d: `M${xA} ${acc.metrics.mid - PLATE_HALF_HEIGHT}v${2 * PLATE_HALF_HEIGHT}`,
            fill: 'none',
            stroke: 'var(--color-card-floor)',
            strokeWidth: 1.5,
        });
        const bounds = { x0: xA + 0.8, x1: xB - 0.8, y: acc.metrics.mid, h: PLATE_HALF_HEIGHT };
        pushArcs(acc, bounds, (i < 2 ? 0.75 : 0.625) * params.diffusion, 1);
    }
}

export function buildPlateScene(acc: SceneAccumulator, params: ProofChamberEngineState): void {
    const ms = (d: number): number => (d / PLATE_REF_RATE) * 1000;
    const frozen = isPlateFrozen(params);
    const inputDelaySum =
        PLATE_INPUT_DIFFUSER_DELAYS[0] +
        PLATE_INPUT_DIFFUSER_DELAYS[1] +
        PLATE_INPUT_DIFFUSER_DELAYS[2] +
        PLATE_INPUT_DIFFUSER_DELAYS[3];
    const t0 = params.predelay + ms(inputDelaySum);
    const len = [PLATE_HALF_DELAYS[0].map(ms), PLATE_HALF_DELAYS[1].map(ms)] as const;
    const whole: readonly [number, number] = [len[0].reduce((a, b) => a + b, 0), len[1].reduce((a, b) => a + b, 0)];
    const loopInfo = computeLoopModel(params);
    const eq = frozen ? () => 0 : buildDecayEq(loopInfo.lossAt, params).at;
    const g = frozen ? 1 : params.decay;
    const shimmerScale = isPlateShimmerActive(params) ? 1 / (1 + params.shimmerAmount) : 1;
    const damp: readonly [number, number] = [
        10 ** (-(loopInfo.lossAt(SIGNAL_FLOW_LOW_HZ) - eq(SIGNAL_FLOW_LOW_HZ)) / 20) / g,
        10 ** (-(loopInfo.lossAt(SIGNAL_FLOW_HIGH_HZ) - eq(SIGNAL_FLOW_HIGH_HZ)) / 20) / g,
    ];
    const apGain = computePlateTankGain(params);

    addPlateInputPath(acc, params, t0);
    const passLists = buildPlatePassLists(t0, acc.maxMs, whole, {
        lo: damp[0] * shimmerScale * g,
        hi: damp[1] * shimmerScale * g,
    });
    for (const k of [1, 0] as const) {
        pushBand(acc, buildPlateStrandPoints(acc, passLists[k], { t0, len, damp, shimmerScale }));
    }
    for (const k of [0, 1] as const) {
        const list = passLists[k];
        for (let i = 0; i < list.length; i += 1) {
            const pass = list[i];
            if (!pass) {
                continue;
            }
            const [b0 = 0, b1 = 0, b2 = 0] = len[pass.side];
            const at = [pass.t, pass.t + b0, pass.t + b0 + b1, pass.t + b0 + b1 + b2, pass.t + whole[pass.side]];
            const info: PlatePassInfo = { strandIndex: k, passIndex: i, t0, len, whole, damp, shimmerScale, apGain };
            const ctx: PlatePassContext = { pass, at, info };
            addPlatePassArcsAndCuts(acc, params, ctx);
            addPlatePassShimmer(acc, params, ctx);
            addPlatePassTaps(acc, ctx);
            addPlatePassLabels(acc, params, ctx);
        }
    }
    pushLabels(
        acc,
        { x: acc.metrics.l - 14, y: 151, text: 'Left half', anchor: 'end' },
        { x: acc.metrics.l - 14, y: 255, text: 'Right half', anchor: 'end' },
        { x: acc.metrics.l - 14, y: acc.metrics.mid + 4, text: frozen ? 'Input closed' : 'Input', anchor: 'end' }
    );
}
