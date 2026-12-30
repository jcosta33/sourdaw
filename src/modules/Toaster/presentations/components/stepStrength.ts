const WEAKEST_STEP = 0.05;
const STRONGEST_STEP = 1;

/** The strength a step can be set to: a step that is on never falls silent. */
export function clampStepStrength(velocity: number): number {
    return Math.max(WEAKEST_STEP, Math.min(STRONGEST_STEP, velocity));
}
