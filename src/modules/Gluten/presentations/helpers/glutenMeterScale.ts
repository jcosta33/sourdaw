/** The needle meter's scale, in its drawing's SVG units. Reduction is a positive number of dB here. */

export const METER_WIDTH = 224;
export const METER_HEIGHT = 126;

/** Where the needle turns, below the drawing's foot. */
export const METER_PIVOT_X = 112;
export const METER_PIVOT_Y = 190;

/** The most reduction the scale shows. Beyond it the needle stays on the last mark. */
export const METER_FULL_DB = 20;
export const METER_MARKS_DB = [METER_FULL_DB, 10, 7, 5, 3, 1, 0];

/** One frame at 60 fps, and how much of the way to its target the needle goes in that time. */
const FRAME_MS = 1000 / 60;
const STEP_PER_FRAME = 0.28;

/** Degrees from upright. The scale is stretched near 0 dB, where most reduction is read. */
export function meterAngle(reductionDb: number): number {
    const shown = Math.min(METER_FULL_DB, Math.max(0, reductionDb));
    return 37 - 74 * (shown / METER_FULL_DB) ** 0.62;
}

/** The point of a reduction's ray at a distance from the pivot. */
export function meterPoint(reductionDb: number, radius: number): { x: number; y: number } {
    const radians = ((meterAngle(reductionDb) - 90) * Math.PI) / 180;
    return { x: METER_PIVOT_X + Math.cos(radians) * radius, y: METER_PIVOT_Y + Math.sin(radians) * radius };
}

export function needleTransform(reductionDb: number): string {
    return `rotate(${meterAngle(reductionDb).toFixed(2)} ${METER_PIVOT_X} ${METER_PIVOT_Y})`;
}

/** Where the damped needle stands after `elapsedMs`, the same at any frame rate. */
export function dampedReduction(shownDb: number, targetDb: number, elapsedMs: number): number {
    const travelled = 1 - (1 - STEP_PER_FRAME) ** (elapsedMs / FRAME_MS);
    return shownDb + (targetDb - shownDb) * travelled;
}
