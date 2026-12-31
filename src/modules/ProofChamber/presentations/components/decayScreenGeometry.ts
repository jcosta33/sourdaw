const MEASURED_LEVELS_DB = [10, 20, 30, 40, 50, 60] as const;

export type DecayScreenBand = {
    frequencyHz: number;
    /** Seconds until the band is this many dB down, or null where the tail does not fall. */
    secondsToDrop: Readonly<Record<(typeof MEASURED_LEVELS_DB)[number], number>> | null;
};

export type DecayScreenContent =
    | { kind: 'waiting' }
    | { kind: 'failed' }
    | { kind: 'decays'; bands: readonly DecayScreenBand[] }
    | { kind: 'reverse'; seconds: number }
    | { kind: 'freeze' };

export const DECAY_SCREEN_HEIGHT = 276;
export const DECAY_SCREEN_FULL_WIDTH = 1168;
export const DECAY_EQ_BANDS = [
    { label: 'LF', hz: 100 },
    { label: 'LM', hz: 400 },
    { label: 'Mid', hz: 1200 },
    { label: 'UM', hz: 3500 },
    { label: 'HF', hz: 8000 },
    { label: 'Air', hz: 12000 },
] as const;

const LOWEST_HZ = 20;
const HIGHEST_HZ = 20_000;
const LONGEST_AXIS_SECONDS = 60;
const AXIS_SECONDS = [0.4, 0.8, 1.2, 2, 4, 8, 12, 20, 40, LONGEST_AXIS_SECONDS];
const SAMPLE_STEP = 2;
/** At each level down: how much of the hue is orange rather than red, and how strong it stands on the screen. */
const SHADE_STOPS = [
    { levelDb: 15, orange: 55, strength: 50 },
    { levelDb: 30, orange: 25, strength: 32 },
    { levelDb: 45, orange: 0, strength: 16 },
    { levelDb: 60, orange: 0, strength: 6 },
] as const;

/** Seconds at a frequency, or null where there is no time to draw. */
export type DecayCurve = (hz: number) => number | null;

export type DecayPlot = {
    width: number;
    left: number;
    right: number;
    top: number;
    bottom: number;
    maxSeconds: number;
    x: (hz: number) => number;
    hz: (x: number) => number;
    y: (seconds: number) => number;
};

export function decayPlot(width: number, content: DecayScreenContent): DecayPlot {
    let peak = 1;
    if (content.kind === 'decays') {
        peak = longestDecaySeconds(content.bands);
    } else if (content.kind === 'reverse') {
        peak = content.seconds;
    } else if (content.kind === 'freeze') {
        peak = LONGEST_AXIS_SECONDS;
    }
    const maxSeconds = AXIS_SECONDS.find((step) => step >= peak * 1.04) ?? LONGEST_AXIS_SECONDS;
    const left = 44;
    const right = width - 56;
    const top = 34;
    const bottom = 252;
    const decades = Math.log(HIGHEST_HZ / LOWEST_HZ);

    return {
        width,
        left,
        right,
        top,
        bottom,
        maxSeconds,
        x: (hz) => left + ((right - left) * Math.log(hz / LOWEST_HZ)) / decades,
        hz: (x) => Math.min(HIGHEST_HZ, LOWEST_HZ * Math.exp(((x - left) / (right - left)) * decades)),
        y: (seconds) => bottom - (bottom - top) * Math.min(1, seconds / maxSeconds),
    };
}

/** Straight between the measured levels, from nothing at 0 dB. */
function secondsAtLevel(times: NonNullable<DecayScreenBand['secondsToDrop']>, levelDb: number): number {
    let lowerDb = 0;
    let lowerSeconds = 0;
    for (const upperDb of MEASURED_LEVELS_DB) {
        const upperSeconds = times[upperDb];
        if (levelDb <= upperDb) {
            return lowerSeconds + ((upperSeconds - lowerSeconds) * (levelDb - lowerDb)) / (upperDb - lowerDb);
        }
        lowerDb = upperDb;
        lowerSeconds = upperSeconds;
    }
    return lowerSeconds;
}

/** A band that is not falling never gets there, so it is drawn as longer than any axis. */
function bandSeconds(band: DecayScreenBand, levelDb: number): number {
    return band.secondsToDrop ? secondsAtLevel(band.secondsToDrop, levelDb) : Number.POSITIVE_INFINITY;
}

type CurvePoint = { position: number; seconds: number };

/** The run from one band to the next on the log frequency axis. */
type Segment = { width: number; secant: number };

/** Null where either end has no time. */
function segmentBetween(lower: CurvePoint | undefined, upper: CurvePoint): Segment | null {
    if (!lower) {
        return null;
    }
    const width = upper.position - lower.position;
    const secant = (upper.seconds - lower.seconds) / width;
    return Number.isFinite(secant) ? { width, secant } : null;
}

/** Level where the values turn or hold, and never steep enough to carry the curve past a neighbour. */
function sharedSlope(first: Segment, second: Segment): number {
    const mean = (first.secant * second.width + second.secant * first.width) / (first.width + second.width);
    const steepest = Math.min(Math.abs(first.secant), Math.abs(second.secant), Math.abs(mean) / 2);
    return (Math.sign(first.secant) + Math.sign(second.secant)) * steepest;
}

/** The slope at one end of a segment: `beyond` adjoins that end, `opposite` the other. */
function endSlope(segment: Segment, beyond: Segment | null | undefined, opposite: Segment | null | undefined): number {
    if (beyond) {
        return sharedSlope(beyond, segment);
    }
    if (opposite) {
        return (3 * segment.secant - sharedSlope(segment, opposite)) / 2;
    }
    return segment.secant;
}

/** The measured time to a level, a monotone cubic through the bands on the log frequency axis. */
export function measuredCurve(bands: readonly DecayScreenBand[], levelDb: number): DecayCurve {
    const points = bands.map((band) => ({
        position: Math.log(band.frequencyHz),
        seconds: bandSeconds(band, levelDb),
    }));
    const segments = points.slice(1).map((upper, index) => segmentBetween(points[index], upper));

    return (hz) => {
        const above = bands.findIndex((band) => band.frequencyHz >= hz);
        const upper = bands[above];
        const lower = bands[Math.max(0, above - 1)];
        if (!upper || !lower) {
            return null;
        }
        const to = bandSeconds(upper, levelDb);
        if (lower === upper) {
            return to;
        }
        const share = Math.log(hz / lower.frequencyHz) / Math.log(upper.frequencyHz / lower.frequencyHz);
        if (share === 1) {
            return to;
        }
        const segment = segments[above - 1];
        if (!segment) {
            return Number.POSITIVE_INFINITY;
        }
        const before = segments[above - 2];
        const after = segments[above];
        const fromSlope = endSlope(segment, before, after);
        const toSlope = endSlope(segment, after, before);
        const from = bandSeconds(lower, levelDb);
        const rise = (to - from) * share * share * (3 - 2 * share);
        const bend = segment.width * share * (1 - share) * (fromSlope * (1 - share) - toSlope * share);
        return from + rise + bend;
    };
}

/** The longest 60 dB time of any band, without end where a band is not falling. */
export function longestDecaySeconds(bands: readonly DecayScreenBand[]): number {
    return Math.max(0, ...bands.map((band) => bandSeconds(band, 60)));
}

/** The line drawn on top: the 60 dB time, the Reverse window or the held block. */
export function topCurve(content: DecayScreenContent, plot: DecayPlot): DecayCurve | null {
    if (content.kind === 'decays') {
        return measuredCurve(content.bands, 60);
    }
    if (content.kind === 'reverse') {
        return () => content.seconds;
    }
    if (content.kind === 'freeze') {
        return () => plot.maxSeconds;
    }
    return null;
}

type Vertex = { x: number; y: number };

/** Unbroken stretches of a curve across the plot. */
function stretches(plot: DecayPlot, curve: DecayCurve): Vertex[][] {
    const all: Vertex[][] = [];
    let current: Vertex[] = [];
    for (let x = plot.left; x < plot.right + SAMPLE_STEP; x += SAMPLE_STEP) {
        const at = Math.min(plot.right, x);
        const seconds = curve(plot.hz(at));
        if (seconds === null) {
            all.push(current);
            current = [];
        } else {
            current.push({ x: at, y: plot.y(seconds) });
        }
    }
    all.push(current);
    return all.filter((stretch) => stretch.length > 1);
}

function vertexText({ x, y }: Vertex): string {
    return `${x.toFixed(1)} ${y.toFixed(2)}`;
}

export function linePath(plot: DecayPlot, curve: DecayCurve): string {
    return stretches(plot, curve)
        .map((stretch) => `M${stretch.map(vertexText).join('L')}`)
        .join('');
}

export function areaPath(plot: DecayPlot, curve: DecayCurve): string {
    return stretches(plot, curve)
        .map((stretch) => {
            const from = stretch.at(0)?.x ?? plot.left;
            const to = stretch.at(-1)?.x ?? plot.right;
            return `M${from} ${plot.bottom}L${stretch.map(vertexText).join('L')}L${to} ${plot.bottom}Z`;
        })
        .join('');
}

/** The colour of the tail once it is `levelDb` down: orange, through dark ember, to ash. */
export function decayShade(levelDb: number): string {
    let lower = { levelDb: 0, orange: 100, strength: 68 };
    let orange = lower.orange;
    let strength = lower.strength;
    for (const upper of SHADE_STOPS) {
        const share = Math.min(1, (levelDb - lower.levelDb) / (upper.levelDb - lower.levelDb));
        orange = lower.orange + (upper.orange - lower.orange) * share;
        strength = lower.strength + (upper.strength - lower.strength) * share;
        if (levelDb <= upper.levelDb) {
            break;
        }
        lower = upper;
    }
    const hue = `color-mix(in oklab, var(--color-part-orange) ${Math.round(orange)}%, var(--color-part-red))`;
    return `color-mix(in oklab, ${hue} ${Math.round(strength)}%, var(--color-card-floor))`;
}

export type DecayPoint = {
    label: string;
    hz: number;
    value: number;
    x: number;
    y: number;
    labelY: number;
};

/** The six Decay EQ points on the curve, each with a label that stands clear of the line beside it. */
export function decayPoints(plot: DecayPlot, curve: DecayCurve | null, multipliers: readonly number[]): DecayPoint[] {
    return DECAY_EQ_BANDS.map(({ label, hz }, index) => {
        const x = plot.x(hz);
        const y = plot.y(curve ? (curve(hz) ?? plot.maxSeconds) : plot.maxSeconds / 2);
        const beside = [-28, -14, 0, 14, 28].map((dx) => plot.y(curve?.(plot.hz(x + dx)) ?? 0));
        const clear = curve ? Math.min(...beside) : y;
        const isCrowded = label === 'Air' && x - plot.x(8000) < 52;
        const labelY = isCrowded ? y + 18 : Math.min(y - 13, clear - 9);
        return { label, hz, value: multipliers[index] ?? 1, x, y, labelY };
    });
}

/** Where the −20 dB and −40 dB names go: the widest part of the tail that no point sits on. */
export function decayLevelLabels(
    plot: DecayPlot,
    bands: readonly DecayScreenBand[]
): { levelDb: number; x: number; y: number }[] {
    const curve = measuredCurve(bands, 60);
    let x: number | null = null;
    let longest = 0;
    for (let at = plot.left + 60; at < plot.right - 60; at += SAMPLE_STEP) {
        const seconds = curve(plot.hz(at)) ?? 0;
        if (seconds > longest && DECAY_EQ_BANDS.every((band) => Math.abs(plot.x(band.hz) - at) > 60)) {
            x = at;
            longest = seconds;
        }
    }
    if (x === null) {
        return [];
    }
    const hz = plot.hz(x);
    function lineAt(levelDb: number): number {
        return plot.y(measuredCurve(bands, levelDb)(hz) ?? 0);
    }
    if (lineAt(50) - lineAt(60) < 13) {
        return [];
    }
    const labelX = x;
    return [20, 40]
        .map((levelDb) => ({ levelDb, x: labelX, y: lineAt(levelDb) }))
        .filter((label) => label.y < plot.bottom - 8);
}

/** The measured 60 dB time of one band, or null before there is a measurement to read it from. */
export function measuredDecaySeconds(content: DecayScreenContent, hz: number): number | null {
    if (content.kind !== 'decays') {
        return null;
    }
    return content.bands.find((band) => band.frequencyHz === hz)?.secondsToDrop?.[60] ?? null;
}

export function formatDecaySeconds(seconds: number): string {
    return seconds > LONGEST_AXIS_SECONDS ? 'Over 60 s' : `${seconds.toFixed(1)} s`;
}
