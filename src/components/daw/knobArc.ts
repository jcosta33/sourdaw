/** The value ring of a knob, drawn as a conic gradient over its 270 degree sweep. */

/** The unlit part of the sweep. */
const UNLIT_ARC = 'var(--color-knob-track)';

export type KnobScale = {
    min: number;
    max: number;
    scale: 'linear' | 'log';
};

/** The fraction of the sweep at which a value stands, held to the ends of the range. */
export function knobFraction(value: number, { min, max, scale }: KnobScale): number {
    let fraction = (value - min) / (max - min);
    if (scale === 'log' && min > 0) {
        fraction = (Math.log(value) - Math.log(min)) / (Math.log(max) - Math.log(min));
    }

    return Math.max(0, Math.min(1, fraction));
}

/** A ring lit between two places on the sweep, given in either order, and clear everywhere else. */
export function buildReachArc(first: number, second: number, color: string): string {
    const litFrom = Math.min(first, second) * 270;
    const litTo = Math.max(first, second) * 270;
    return `conic-gradient(from 225deg, transparent ${litFrom}deg, ${color} ${litFrom}deg, ${color} ${litTo}deg, transparent ${litTo}deg)`;
}

/** A ring lit from the start of the sweep up to the value. */
export function buildUnipolarArc(normalized: number, color: string): string {
    const valueDeg = normalized * 270;
    return `conic-gradient(from 225deg, ${color} 0deg, ${color} ${valueDeg}deg, ${UNLIT_ARC} ${valueDeg}deg, ${UNLIT_ARC} 270deg, transparent 270deg)`;
}

/** A ring lit outward from an origin fraction to the value. */
export function buildOriginArc(normalized: number, origin: number, color: string): string {
    const originDeg = origin * 270;
    const valueDeg = normalized * 270;
    // Lit between the origin and the value, whichever side of the origin the value is on.
    const litFrom = Math.min(originDeg, valueDeg);
    const litTo = Math.max(originDeg, valueDeg);
    return `conic-gradient(from 225deg, ${UNLIT_ARC} 0deg, ${UNLIT_ARC} ${litFrom}deg, ${color} ${litFrom}deg, ${color} ${litTo}deg, ${UNLIT_ARC} ${litTo}deg, ${UNLIT_ARC} 270deg, transparent 270deg)`;
}

/** A ring lit outward from the center of the sweep (50% = 135deg from start) to the value. */
export function buildBipolarArc(normalized: number, color: string): string {
    return buildOriginArc(normalized, 0.5, color);
}

/** The fraction of the sweep at which an optional `arcOrigin` sits. */
export function resolveOriginFraction(arcOrigin: number | undefined, range: KnobScale): number | undefined {
    if (arcOrigin === undefined) {
        return undefined;
    }
    return knobFraction(arcOrigin, range);
}

/** A value ring lit from `originFraction` when set, center when `bipolar`, or the sweep start. */
export function buildValueArc(
    normalized: number,
    { bipolar, originFraction, color }: { bipolar: boolean; originFraction?: number; color: string }
): string {
    if (originFraction !== undefined) {
        return buildOriginArc(normalized, originFraction, color);
    }
    if (bipolar) {
        return buildBipolarArc(normalized, color);
    }
    return buildUnipolarArc(normalized, color);
}
