import { decayShade } from './decayScreenGeometry';
import { gainToLossDb, type SignalFlowEngineKind } from './signalFlowModel';

export const SIGNAL_FLOW_FULL_WIDTH = 1168;
export const SIGNAL_FLOW_HEIGHT = 407;

export const BAND_FILL = 'color-mix(in oklab, var(--color-part-orange) 36%, var(--color-card-floor))';
export const BAND_RIM = 'color-mix(in oklab, var(--color-part-orange) 74%, var(--color-card-floor))';
export const PRE_FILL = 'color-mix(in oklab, var(--color-part-steel) 38%, var(--color-card-floor))';

export type SignalFlowMetrics = {
    readonly l: number;
    readonly r: number;
    readonly top: number;
    readonly bot: number;
    readonly rail: number;
    readonly a: number;
    readonly b: number;
    readonly mid: number;
    readonly swayX: number;
};

export type SignalFlowGradient = {
    readonly id: string;
    readonly x1: number;
    readonly y1: number;
    readonly x2: number;
    readonly y2: number;
    readonly gradientUnits: 'userSpaceOnUse' | 'objectBoundingBox';
    readonly stops: readonly { readonly offset: string; readonly color: string }[];
};

export type SignalFlowPath = {
    readonly id: string;
    readonly d: string;
    readonly fill: string;
    readonly stroke: string;
    readonly strokeWidth?: number;
    readonly strokeDasharray?: string;
    readonly opacity?: number;
    readonly title?: string;
};

export type SignalFlowDot = {
    readonly id: string;
    readonly cx: number;
    readonly cy: number;
    readonly r: number;
    readonly fill: string;
    readonly opacity?: number;
    readonly title?: string;
};

export type SignalFlowLabel = {
    readonly id: string;
    readonly x: number;
    readonly y: number;
    readonly text: string;
    readonly anchor: 'start' | 'middle' | 'end';
    readonly halo?: boolean;
    readonly opacity?: number;
    readonly title?: string;
};

export type SignalFlowTick = {
    readonly x: number;
    readonly text: string;
};

export type SignalFlowClipRect = {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
};

export type SignalFlowScene = {
    readonly width: number;
    readonly height: number;
    readonly metrics: SignalFlowMetrics;
    readonly windowMs: number;
    readonly kind: SignalFlowEngineKind;
    readonly ariaLabel: string;
    readonly gridPaths: readonly string[];
    readonly ticks: readonly SignalFlowTick[];
    readonly railPath: string;
    readonly sideLabels: readonly SignalFlowLabel[];
    readonly clipRect: SignalFlowClipRect | null;
    readonly gradients: readonly SignalFlowGradient[];
    readonly underPaths: readonly SignalFlowPath[];
    readonly bandPaths: readonly SignalFlowPath[];
    readonly overPaths: readonly SignalFlowPath[];
    readonly dots: readonly SignalFlowDot[];
    readonly labels: readonly SignalFlowLabel[];
};

export type SceneAccumulator = {
    readonly metrics: SignalFlowMetrics;
    readonly maxMs: number;
    readonly xOf: (ms: number) => number;
    readonly nextId: (kind: string) => string;
    readonly gradients: SignalFlowGradient[];
    readonly underPaths: SignalFlowPath[];
    readonly bandPaths: SignalFlowPath[];
    readonly overPaths: SignalFlowPath[];
    readonly dots: SignalFlowDot[];
    readonly labels: SignalFlowLabel[];
    clipRect: SignalFlowClipRect | null;
};

type PathLayer = 'under' | 'band' | 'over';
type PathInput = Omit<SignalFlowPath, 'id'>;
type DotInput = Omit<SignalFlowDot, 'id'>;
type LabelInput = Omit<SignalFlowLabel, 'id'>;

export function createSceneAccumulator(
    metrics: SignalFlowMetrics,
    maxMs: number,
    xOf: (ms: number) => number
): SceneAccumulator {
    let seq = 0;
    return {
        metrics,
        maxMs,
        xOf,
        nextId: (kind) => {
            seq += 1;
            return `${kind}-${seq}`;
        },
        gradients: [],
        underPaths: [],
        bandPaths: [],
        overPaths: [],
        dots: [],
        labels: [],
        clipRect: null,
    };
}

export function pushPaths(acc: SceneAccumulator, layer: PathLayer, ...items: readonly PathInput[]): void {
    const target = { under: acc.underPaths, band: acc.bandPaths, over: acc.overPaths }[layer];
    for (const item of items) {
        target.push({ ...item, id: acc.nextId(layer) });
    }
}

export function pushDots(acc: SceneAccumulator, ...items: readonly DotInput[]): void {
    for (const item of items) {
        acc.dots.push({ ...item, id: acc.nextId('dot') });
    }
}

export function pushLabels(acc: SceneAccumulator, ...items: readonly LabelInput[]): void {
    for (const item of items) {
        acc.labels.push({ ...item, id: acc.nextId('label') });
    }
}

export function coreShade(level: number): string {
    return decayShade(Math.min(14, gainToLossDb(Math.max(level, 1e-3)) * 1.6));
}

export function smoothStep(t: number): number {
    const u = Math.min(1, Math.max(0, t));
    return u * u * (3 - 2 * u);
}

export function pushBand(acc: SceneAccumulator, points: readonly [number, number, number, number][]): void {
    const first = points[0];
    const last = points[points.length - 1];
    if (!first || !last) {
        return;
    }
    const gradId = `lv${acc.gradients.length}`;
    const x0 = first[0];
    const x1 = last[0];
    const span = Math.max(1e-4, x1 - x0);
    const stops = points
        .filter((_, index) => index % 12 === 0 || index === points.length - 1)
        .map((pt) => ({ offset: ((pt[0] - x0) / span).toFixed(4), color: coreShade(pt[3] / 25) }));
    acc.gradients.push({ id: gradId, x1: x0, y1: 0, x2: x1, y2: 0, gradientUnits: 'userSpaceOnUse', stops });

    const reversed = [...points].reverse();
    const shape = (col: 2 | 3): string => {
        const top = points.map((p) => `${p[0].toFixed(1)} ${(p[1] - p[col]).toFixed(2)}`).join('L');
        const bot = reversed.map((p) => `${p[0].toFixed(1)} ${(p[1] + p[col]).toFixed(2)}`).join('L');
        return `M${top}L${bot}Z`;
    };
    const outer = shape(2);
    pushPaths(
        acc,
        'band',
        { d: outer, fill: 'none', stroke: 'var(--color-card-floor)', strokeWidth: 7 },
        { d: outer, fill: BAND_FILL, stroke: BAND_RIM },
        { d: shape(3), fill: `url(#${gradId})`, stroke: 'none' }
    );
}

export function pushArcs(
    acc: SceneAccumulator,
    bounds: { readonly x0: number; readonly x1: number; readonly y: number; readonly h: number },
    gain: number,
    level: number
): void {
    if (Math.abs(gain) < 0.005) {
        return;
    }
    const { x0, x1, y, h } = bounds;
    const up = Math.min(20, 5 + (x1 - x0) * 0.3);
    const width = Number((5 * Math.abs(gain) * Math.sqrt(level) * Math.min(1, 0.3 + (x1 - x0) / 16)).toFixed(2));
    const topY = y - h - 3;
    const botY = y + h + 3;
    const topCurve = `M${x0} ${topY}C${x0} ${topY - up} ${x1} ${topY - up} ${x1} ${topY}`;
    const botCurve = `M${x1} ${botY}C${x1} ${botY + up} ${x0} ${botY + up} ${x0} ${botY}`;
    pushPaths(acc, 'over', {
        d: `${topCurve}${botCurve}`,
        fill: 'none',
        stroke: 'var(--color-part-orange)',
        strokeWidth: width,
        title: 'Diffuser: part of the sound skips ahead, part goes round again',
    });
}
