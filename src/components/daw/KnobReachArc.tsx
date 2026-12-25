import { type ReactElement } from 'react';

import { buildReachArc, knobFraction, type KnobScale } from './knobArc';

/** Two values of a knob, in its own units, that bound what something else can set it to. */
export type KnobReach = {
    from: number;
    to: number;
};

/** Leaves the outer 2px of the box painted. */
const RING_MASK = 'radial-gradient(closest-side, transparent calc(100% - 2px), black 0)';

type KnobReachArcProps = KnobScale & {
    reach: KnobReach | undefined;
};

/**
 * A thin arc 5px outside a knob's dial over the values it reaches. It is decoration: whoever sets the reach
 * says it in words elsewhere. Like the value ring, it is a gradient, which forced colours do not paint.
 */
export const KnobReachArc = ({ reach, ...knobScale }: KnobReachArcProps): ReactElement | null => {
    if (!reach) {
        return null;
    }

    const from = knobFraction(reach.from, knobScale);
    const to = knobFraction(reach.to, knobScale);
    if (from === to) {
        return null;
    }

    return (
        <div
            data-knob-reach=""
            aria-hidden="true"
            className="pointer-events-none absolute -inset-[5px] rounded-full"
            style={{ background: buildReachArc(from, to, 'var(--color-accent-lavender)'), mask: RING_MASK }}
        />
    );
};
