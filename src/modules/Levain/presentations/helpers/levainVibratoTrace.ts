import { type ExpressionConfig } from '../../models/LevainPatch';

const LEFT = 44;
const SIDE = 16;
const TOP = 32;
const FOOT = 26;
const SECONDS = 3;
const STEPS = 1200;
/** Cents from the held note to the top of the plot: the most Depth can ask for. */
const SCALE_CENTS = 50;
/** Below this depth the engine leaves a voice's pitch alone. */
const MIN_DEPTH_CENTS = 0.1;
const MIN_RATE_HZ = 0.1;

export type LevainVibratoSetting = { depthCents: number; rateHz: number };

/** The depth and rate the engine takes from a position of the Vibrato knob. */
export function vibratoSetting(knob: number, expression: ExpressionConfig): LevainVibratoSetting {
    const { vibratoDepthMax, vibratoRateMin, vibratoRateMax } = expression;
    return {
        depthCents: knob * vibratoDepthMax,
        rateHz: vibratoRateMin + knob * (vibratoRateMax - vibratoRateMin),
    };
}

/** How far a held note stands from its pitch this long after it started, the swing fading in. */
export function vibratoCents(seconds: number, setting: LevainVibratoSetting, onsetDelay: number): number {
    const { depthCents, rateHz } = setting;
    if (depthCents < MIN_DEPTH_CENTS || rateHz <= 0) {
        return 0;
    }

    let onset = 1;
    if (onsetDelay > 0) {
        onset = Math.min(1, seconds / onsetDelay);
    }
    return depthCents * onset * Math.sin(2 * Math.PI * Math.max(MIN_RATE_HZ, rateHz) * seconds);
}

/** One held note over three seconds: at the Vibrato knob's value, and behind it with the knob at the top. */
export function buildLevainVibratoTrace({
    width,
    height,
    knob,
    expression,
}: {
    width: number;
    height: number;
    knob: number;
    expression: ExpressionConfig;
}) {
    const left = LEFT;
    const right = width - SIDE;
    const top = TOP;
    const bottom = height - FOOT;
    const middle = (top + bottom) / 2;
    const x = (seconds: number): number => left + (seconds / SECONDS) * (right - left);
    const y = (cents: number): number => middle - ((cents / SCALE_CENTS) * (bottom - top)) / 2;
    const times = Array.from({ length: STEPS + 1 }, (_, index) => (index / STEPS) * SECONDS);

    const wave = (setting: LevainVibratoSetting): string => {
        const points = times.map((seconds) => {
            const cents = vibratoCents(seconds, setting, expression.vibratoOnsetDelay);
            return `${x(seconds).toFixed(1)} ${y(cents).toFixed(1)}`;
        });
        return `M ${points.join(' L ')}`;
    };

    const current = vibratoSetting(knob, expression);
    const full = vibratoSetting(1, expression);
    const fadedIn = x(expression.vibratoOnsetDelay);
    const reach = y(full.depthCents);
    const floor = y(-full.depthCents);
    const gridLines = [-50, -25, 25, 50].map((cents) => `M ${left} ${y(cents)} H ${right}`);

    return {
        left,
        right,
        top,
        bottom,
        grid: gridLines.join(' '),
        axis: `M ${left} ${y(0)} H ${right}`,
        range: `M ${left} ${middle} L ${fadedIn} ${reach} H ${right} V ${floor} H ${fadedIn} Z`,
        fullWave: wave(full),
        currentWave: wave(current),
        current,
        cents: [SCALE_CENTS, 0, -SCALE_CENTS].map((value) => ({ value, y: y(value) })),
        seconds: [0, 0.5, 1, 1.5, 2, 2.5, SECONDS].map((value) => ({ value, x: x(value) })),
    };
}
