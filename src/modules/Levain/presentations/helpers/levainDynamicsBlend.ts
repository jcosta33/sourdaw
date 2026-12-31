import { crossfadeWeights } from './levainHallBlocks';

const SIDE = 16;
const TOP = 32;
const FOOT = 26;
const STEPS = 80;
/** How near a side the marked value's text may come before it would cover "Soft" or "Loud". */
const VALUE_ROOM = 44;

export type LevainBlendLayer = {
    line: string;
    area: string;
    /** Height of the layer where the marked value crosses it. */
    mark: number;
};

/**
 * Gain of the soft and of the loud layer across the Dynamics knob. The engine always shapes the knob with its
 * S-curve, whichever curve the patch names.
 */
export function buildLevainDynamicsBlend({
    width,
    height,
    dynamics,
}: {
    width: number;
    height: number;
    dynamics: number;
}) {
    const left = SIDE;
    const right = width - SIDE;
    const top = TOP;
    const bottom = height - FOOT;
    const marked = Math.min(1, Math.max(0, dynamics));
    const x = (position: number): number => left + position * (right - left);
    const y = (gain: number): number => bottom - gain * (bottom - top);
    const positions = Array.from({ length: STEPS + 1 }, (_, index) => index / STEPS);

    const layer = (name: 'soft' | 'loud'): LevainBlendLayer => {
        const points = positions.map((at) => `${x(at).toFixed(1)} ${y(crossfadeWeights(at)[name]).toFixed(1)}`);
        const line = `M ${points.join(' L ')}`;
        return {
            line,
            area: `${line} L ${right} ${bottom} L ${left} ${bottom} Z`,
            mark: y(crossfadeWeights(marked)[name]),
        };
    };

    const quarters = [0.25, 0.5, 0.75];
    const grid = quarters.map((at) => `M ${left} ${y(at)} H ${right} M ${x(at)} ${top} V ${bottom}`);

    return {
        left,
        right,
        top,
        bottom,
        grid: grid.join(' '),
        markX: x(marked),
        valueX: Math.min(right - VALUE_ROOM, Math.max(left + VALUE_ROOM, x(marked))),
        soft: layer('soft'),
        loud: layer('loud'),
    };
}
