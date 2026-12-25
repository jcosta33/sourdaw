/** The value ring of a knob, drawn as a conic gradient over its 270 degree sweep. */

/** The unlit part of the sweep. */
const UNLIT_ARC = 'var(--color-knob-track)';

/** A ring lit from the start of the sweep up to the value. */
export function buildUnipolarArc(normalized: number, color: string): string {
    const valueDeg = normalized * 270;
    return `conic-gradient(from 225deg, ${color} 0deg, ${color} ${valueDeg}deg, ${UNLIT_ARC} ${valueDeg}deg, ${UNLIT_ARC} 270deg, transparent 270deg)`;
}

/** A ring lit outward from the center of the sweep (50% = 135deg from start) to the value. */
export function buildBipolarArc(normalized: number, color: string): string {
    const centerDeg = 135;
    const valueDeg = normalized * 270;
    // Lit between the center and the value, whichever side of the center the value is on.
    const litFrom = Math.min(centerDeg, valueDeg);
    const litTo = Math.max(centerDeg, valueDeg);
    return `conic-gradient(from 225deg, ${UNLIT_ARC} 0deg, ${UNLIT_ARC} ${litFrom}deg, ${color} ${litFrom}deg, ${color} ${litTo}deg, ${UNLIT_ARC} ${litTo}deg, ${UNLIT_ARC} 270deg, transparent 270deg)`;
}
